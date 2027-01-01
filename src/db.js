import path from 'node:path';
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { normalizeNumber } from './matcher.js';
import { migrateSearchIndex, updateSearchIndex, searchIndexSql, PENDING_SQL } from './searchIndex.js';

export function initSchema(db) {
  db.pragma('journal_mode = WAL');
  // WAL's standard companions (see also every plugin that opens catalog.db):
  //  • synchronous=NORMAL — durable across an app crash (only an OS/power crash
  //    can lose the last txn), and much faster than the FULL default on the
  //    write-heavy paths (scans, the on-demand sync).
  //  • busy_timeout — a momentarily-locked DB (a plugin write overlapping the
  //    server) retries for 5s instead of erroring SQLITE_BUSY immediately.
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  //  • journal_size_limit — after a big batch (a remote sync, a relink) the WAL
  //    is truncated back to 64 MB at the next checkpoint instead of keeping
  //    its peak size on disk for good.
  db.pragma('journal_size_limit = 67108864');
  db.exec(`
    CREATE TABLE IF NOT EXISTS series (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      publisher TEXT,
      year TEXT,
      cover_url TEXT,
      complete INTEGER NOT NULL DEFAULT 0,
      followed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS issues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      series_id INTEGER NOT NULL REFERENCES series(id),
      title TEXT NOT NULL,
      issue_number TEXT,
      url TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      file_path TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_issues_series ON issues(series_id);
    CREATE INDEX IF NOT EXISTS idx_issues_status ON issues(status);
    -- scan_overrides held folder → series picks for a scan report that no
    -- released version ever wrote to; nothing reads it any more.
    DROP TABLE IF EXISTS scan_overrides;
    -- A file assigned to a ComicVine issue by hand (its number could not be
    -- read, or was read wrongly). Keyed by path; every relink honours it.
    CREATE TABLE IF NOT EXISTS file_issue_overrides (
      path TEXT PRIMARY KEY,
      cv_issue_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS library_files (
      path TEXT PRIMARY KEY, dir TEXT, name TEXT, size INTEGER, mtime INTEGER,
      page_count INTEGER, has_metadata INTEGER DEFAULT 0,
      ci_series TEXT, ci_number TEXT, ci_volume TEXT, ci_title TEXT,
      series_id INTEGER, issue_id INTEGER, cv_issue_id INTEGER,
      valid INTEGER DEFAULT 1, error TEXT, verified INTEGER DEFAULT 0, scanned_at TEXT
    );
    CREATE TABLE IF NOT EXISTS cv_series (
      comicvine_id INTEGER PRIMARY KEY,
      name TEXT, publisher TEXT, start_year TEXT,
      count_of_issues INTEGER, description TEXT, image_url TEXT,
      site_detail_url TEXT,
      cached_at TEXT
    );
    CREATE TABLE IF NOT EXISTS cv_issues (
      comicvine_id INTEGER PRIMARY KEY,
      cv_series_id INTEGER NOT NULL,
      issue_number TEXT, name TEXT,
      cover_date TEXT, store_date TEXT,
      description TEXT, credits TEXT, site_detail_url TEXT, image_url TEXT,
      has_detail INTEGER NOT NULL DEFAULT 0,
      cached_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_cvissues_series ON cv_issues(cv_series_id);
    CREATE TABLE IF NOT EXISTS grabs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      issue_id INTEGER NOT NULL,
      source TEXT NOT NULL,
      client TEXT,
      download_id TEXT,
      category TEXT,
      title TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      error TEXT,
      grabbed_at TEXT NOT NULL DEFAULT (datetime('now')),
      imported_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_grabs_status ON grabs(status);
    -- Releases that failed to download and shouldn't be auto-grabbed again. A
    -- broken usenet post (failed par2/repair, missing articles) is recorded here
    -- so a retry falls through to the next-best release instead of re-fetching
    -- the same dud. Keyed by both indexer guid and a normalized title, so it's
    -- caught even when the same release is re-posted under a fresh guid.
    CREATE TABLE IF NOT EXISTS release_blacklist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      guid TEXT,
      title_norm TEXT,
      issue_id INTEGER,
      reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_blacklist_guid ON release_blacklist(source, guid);
    CREATE INDEX IF NOT EXISTS idx_blacklist_title ON release_blacklist(source, title_norm);
    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL, level TEXT NOT NULL, category TEXT, message TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedule_state (
      key TEXT PRIMARY KEY,
      last_run INTEGER
    );
    CREATE TABLE IF NOT EXISTS jobs_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT, label TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      done INTEGER DEFAULT 0, total INTEGER DEFAULT 0, message TEXT,
      result TEXT, error TEXT,
      started_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_started ON jobs_history(started_at);
    CREATE TABLE IF NOT EXISTS import_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      series_id INTEGER, series_title TEXT,
      issue_title TEXT, issue_number TEXT, cv_issue_id INTEGER,
      source TEXT, path TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_history_ts ON import_history(ts);
    CREATE TABLE IF NOT EXISTS import_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      folder TEXT UNIQUE NOT NULL,
      name TEXT, year TEXT, publisher TEXT, file_count INTEGER,
      cv_id INTEGER, cv_name TEXT, cv_year TEXT, cv_image TEXT,
      confidence TEXT, status TEXT NOT NULL DEFAULT 'review',
      series_type TEXT, -- inferred library type ('manga' from ComicInfo's Manga tag); null = comic
      library_id INTEGER, -- library whose root folder contains this candidate; null = default
      scanned_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    -- Personal follows: each user's own pull list. Distinct from
    -- series.followed, which is the GLOBAL monitor flag driving download
    -- automation (name kept for compatibility — plugins query it directly).
    CREATE TABLE IF NOT EXISTS user_follows (
      user_id INTEGER NOT NULL,
      series_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, series_id)
    );
  `);
}

export const MONITOR_STATES = ['all', 'new', 'none'];

// Does the series' policy want this issue? Shared by the wanted_issues view
// and the pick helpers (aliases: s = series, ci = cv_issues) so there is one
// definition. 'new' compares issue numbers numerically — an issue without a
// plain number (an annual, a special) is only wanted under 'all' or by pick.
const PLAIN_NUMBER = `ltrim(trim(ci.issue_number), '-.#') GLOB '[0-9¼½¾]*' AND ci.issue_number NOT GLOB '*[A-Za-z][A-Za-z][A-Za-z][A-Za-z]*'`; // "12 A" is one, "2026 Annual" is not
const NUMBER_VALUE = "CAST(ltrim(trim(ci.issue_number), '#') AS REAL)"; // "#12" is 12
const POLICY_WANTS = `CASE s.monitor
  WHEN 'all' THEN 1
  WHEN 'new' THEN (s.monitor_from IS NOT NULL AND ${PLAIN_NUMBER} AND ${NUMBER_VALUE} >= CAST(s.monitor_from AS REAL))
  ELSE 0 END`;

/** Does the series' monitoring policy cover this issue, owned or not? */
export const policyWants = (db, seriesId, cvIssueId) => !!db.prepare(`SELECT ${POLICY_WANTS} w FROM series s
  JOIN cv_issues ci ON ci.cv_series_id = s.cv_id WHERE s.id=? AND ci.comicvine_id=?`).get(seriesId, cvIssueId)?.w;

// Add columns introduced after the first release to pre-existing databases.
function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(series)').all().map((c) => c.name);
  if (!cols.includes('complete')) {
    db.exec('ALTER TABLE series ADD COLUMN complete INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('followed')) {
    db.exec('ALTER TABLE series ADD COLUMN followed INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('year')) {
    db.exec('ALTER TABLE series ADD COLUMN year TEXT');
  }
  const lf = db.prepare('PRAGMA table_info(library_files)').all().map((c) => c.name);
  // Comic archives indexed as valid with no pages, from before page-less
  // archives were flagged (2026-10-08): give them the verdict a scan now
  // gives, so the issue counts as missing instead of owned-but-unreadable.
  if (lf.includes('page_count') && lf.includes('error')) {
    db.prepare(`UPDATE library_files SET valid=0, error='no pages — the archive contains no images'
      WHERE valid=1 AND page_count=0 AND (lower(path) LIKE '%.cbz' OR lower(path) LIKE '%.cbr')`).run();
  }
  if (lf.length && !lf.includes('series_id')) db.exec('ALTER TABLE library_files ADD COLUMN series_id INTEGER');
  if (lf.length && !lf.includes('issue_id')) db.exec('ALTER TABLE library_files ADD COLUMN issue_id INTEGER');
  if (lf.length && !lf.includes('cv_issue_id')) db.exec('ALTER TABLE library_files ADD COLUMN cv_issue_id INTEGER');
  // Imported for an issue its own metadata disagreed with (since covered by our
  // tag). Never weighed against the other copies of that issue.
  if (lf.length && !lf.includes('doubtful')) db.exec('ALTER TABLE library_files ADD COLUMN doubtful INTEGER NOT NULL DEFAULT 0');
  if (lf.length) db.exec('CREATE INDEX IF NOT EXISTS idx_libfiles_series ON library_files(series_id)');
  // Ownership/size/corrupt rollups on the Library grid probe "valid files for
  // this series" once per row — a composite keeps that an empty-range seek even
  // across a very large collection (e.g. 100k+ file-less on-demand ebook rows).
  if (lf.length && lf.includes('valid')) db.exec('CREATE INDEX IF NOT EXISTS idx_libfiles_series_valid ON library_files(series_id, valid)');
  // "Is this CV issue owned?" is probed constantly (wanted list, pack imports,
  // ownership rollups) — without this index each probe scans the whole table.
  if (lf.length && lf.includes('cv_issue_id')) db.exec('CREATE INDEX IF NOT EXISTS idx_libfiles_cvissue ON library_files(cv_issue_id)');
  // ComicVine identity: link a series to its canonical CV volume.
  if (!cols.includes('cv_id')) db.exec('ALTER TABLE series ADD COLUMN cv_id INTEGER');
  if (!cols.includes('cv_locked')) db.exec('ALTER TABLE series ADD COLUMN cv_locked INTEGER NOT NULL DEFAULT 0');
  // Per-comic folder on disk (Radarr-style). NULL = derived (from files / root folder).
  if (!cols.includes('path')) db.exec('ALTER TABLE series ADD COLUMN path TEXT');
  // User-added alternative names used when searching download sources (indexers
  // sometimes name a volume differently, e.g. "2000 AD" vs "2000AD"). Newline-sep.
  if (!cols.includes('aliases')) db.exec('ALTER TABLE series ADD COLUMN aliases TEXT');
  // Mature/restricted flag. When 1, the series (and its issues, files, releases)
  // are hidden from any user whose role lacks the library.restricted permission.
  if (!cols.includes('restricted')) db.exec('ALTER TABLE series ADD COLUMN restricted INTEGER NOT NULL DEFAULT 0');
  // Local description for self-described series (plugin-registered types whose
  // metadata lives on the series row itself). CV-matched series keep using the
  // cached cv_series description; this column stays NULL for them.
  if (!cols.includes('description')) db.exec('ALTER TABLE series ADD COLUMN description TEXT');
  // Library type: 'comic' (default) | 'manga' | future types (e.g. 'magazine').
  // Kept as free TEXT so new types don't need a migration; consumers treat
  // unknown values as 'comic'. Drives parsing conventions (chapters vs issues),
  // reader defaults (RTL), and library filtering.
  if (!cols.includes('type')) db.exec("ALTER TABLE series ADD COLUMN type TEXT NOT NULL DEFAULT 'comic'");
  // Explicit libraries: named containers with a behavior type and optionally
  // their own root folder. series.library_id NULL = the implicit default
  // library (classic single-library behavior).
  db.exec(`CREATE TABLE IF NOT EXISTS libraries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'comic',
    root_folder TEXT,
    folder_pattern TEXT, -- per-library folder naming; null = the global pattern
    restricted INTEGER NOT NULL DEFAULT 0, -- members ride the mature-content machinery
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  if (!cols.includes('library_id')) db.exec('ALTER TABLE series ADD COLUMN library_id INTEGER');
  // series is now large (an on-demand book catalog can hold 100k+ rows), and
  // /api/status polls run per-library counts, a GROUP BY type, and a followed
  // count every tick — all full scans without these. type/library_id are
  // ALTER-added above, so the indexes must be created here, after the columns.
  // (library_id, title) supersedes the old library_id-only index (same prefix)
  // and additionally lets a title-sorted library page walk the index in order
  // and stop at LIMIT — a switch into a 179k-row library dropped ~150ms → ~2ms.
  // The bare title index does the same for the all-libraries view.
  db.exec('CREATE INDEX IF NOT EXISTS idx_series_lib_title ON series(library_id, title)');
  db.exec('DROP INDEX IF EXISTS idx_series_library');
  db.exec('CREATE INDEX IF NOT EXISTS idx_series_title ON series(title)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_series_type ON series(type)');
  // Books keep their author in the publisher slot: OPDS "by author" and the
  // author pages look series up by it. Publisher alone, not (type, publisher):
  // the composite one drew text searches into walking every book through it.
  db.exec('CREATE INDEX IF NOT EXISTS idx_series_publisher ON series(publisher)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_series_followed ON series(followed) WHERE followed=1');
  // restrictedSeriesIds runs per request for non-mature roles (and on several
  // queue/history routes unconditionally) — a partial index makes it an index
  // scan of the few restricted rows instead of a 320k-row table scan.
  db.exec('CREATE INDEX IF NOT EXISTS idx_series_restricted ON series(restricted) WHERE restricted=1');
  // getSeriesByCvId runs 100× per Add-series search (flagging results already
  // in the collection) — without this index each lookup table-scans, which at
  // 320k series froze the event loop ~20s per search.
  db.exec('CREATE INDEX IF NOT EXISTS idx_series_cv ON series(cv_id)');
  const libCols = db.prepare('PRAGMA table_info(libraries)').all().map((c) => c.name);
  if (libCols.length && !libCols.includes('folder_pattern')) db.exec('ALTER TABLE libraries ADD COLUMN folder_pattern TEXT');
  if (libCols.length && !libCols.includes('restricted')) db.exec('ALTER TABLE libraries ADD COLUMN restricted INTEGER NOT NULL DEFAULT 0');
  // Per-library tag placement override: null = global setting, 'embed' |
  // 'sidecar'. Sidecar keeps archives byte-identical (seeding/share-safe).
  if (libCols.length && !libCols.includes('tag_placement')) db.exec('ALTER TABLE libraries ADD COLUMN tag_placement TEXT');
  // The library new comic series land in when nothing names one (Settings →
  // Libraries). At most one row is flagged; none = the first comic library.
  if (libCols.length && !libCols.includes('is_default')) db.exec('ALTER TABLE libraries ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0');
  // Per-library metadata sources: an ordered list of provider ids like the
  // app-wide metadataSources setting; null = use the app-wide list.
  if (libCols.length && !libCols.includes('metadata_sources')) db.exec('ALTER TABLE libraries ADD COLUMN metadata_sources TEXT');
  const cvcols = db.prepare('PRAGMA table_info(cv_series)').all().map((c) => c.name);
  if (cvcols.length && !cvcols.includes('site_detail_url')) db.exec('ALTER TABLE cv_series ADD COLUMN site_detail_url TEXT');
  // ComicVine-provided alternative names (its `aliases` field, newline-separated).
  if (cvcols.length && !cvcols.includes('aliases')) db.exec('ALTER TABLE cv_series ADD COLUMN aliases TEXT');
  const cvi = db.prepare('PRAGMA table_info(cv_issues)').all().map((c) => c.name);
  for (const col of ['description', 'credits', 'site_detail_url', 'image_url']) {
    if (cvi.length && !cvi.includes(col)) db.exec(`ALTER TABLE cv_issues ADD COLUMN ${col} TEXT`);
  }
  // Metron enrichment fields (the metadata service's enrich=metron) + the CV fields we
  // didn't originally store. Only populated when the metadata endpoint
  // supports enrichment / the fetch carries them.
  for (const col of ['metron_rating', 'metron_status', 'metron_year_end', 'metron_series_type',
                     'metron_imprint', 'metron_genres', 'metron_sort_name', 'metron_gcd_id', 'deck']) {
    if (cvcols.length && !cvcols.includes(col)) db.exec(`ALTER TABLE cv_series ADD COLUMN ${col} TEXT`);
  }
  // Per-issue: full CV credit arrays + every Metron extra. metron_checked
  // marks "enrichment answered" (hit or miss) so detail rows cached before
  // enrichment existed re-fetch exactly once, not forever.
  // metron_characters/_teams/_arcs matter most: ComicVine carries characters
  // for ~6% of issues and almost none before 1980 (they are hand-tagged
  // there), so for most of a library Metron is the only source of them.
  for (const col of ['metron_price', 'metron_upc', 'metron_story_titles', 'metron_reprints', 'metron_checked',
                     'metron_isbn', 'metron_sku', 'metron_foc_date', 'metron_variants', 'metron_cover_hash', 'metron_rating',
                     'metron_characters', 'metron_teams', 'metron_arcs', 'metron_universes', 'metron_credits',
                     'metron_description', 'metron_title', 'metron_alt_number', 'metron_page_count',
                     'metron_imprint', 'metron_publisher', 'metron_resource_url', 'metron_image', 'metron_gcd_id',
                     'character_credits', 'team_credits', 'location_credits', 'story_arc_credits', 'associated_images']) {
    if (cvi.length && !cvi.includes(col)) db.exec(`ALTER TABLE cv_issues ADD COLUMN ${col} TEXT`);
  }
  // Metadata editor: user_fields is a JSON array of column names the user has
  // edited by hand. Every sync path (refresh, match, enrichment) preserves
  // those columns — an edit survives any number of refreshes until reset.
  if (cvcols.length && !cvcols.includes('user_fields')) db.exec('ALTER TABLE cv_series ADD COLUMN user_fields TEXT');
  if (cvi.length && !cvi.includes('user_fields')) db.exec('ALTER TABLE cv_issues ADD COLUMN user_fields TEXT');
  // Where a cached record comes from: meta_source names its catalog
  // ('comicvine', 'mangadex', 'metron', or a plugin's), meta_ref the id that
  // catalog itself uses (text: MangaDex and BnF ids are not numbers). The
  // integer comicvine_id stays the row's key everywhere else; it no longer
  // carries meaning. Metadata lookups route on meta_source (src/metadata.js).
  for (const [table, have] of [['cv_series', cvcols], ['cv_issues', cvi]]) {
    if (!have.length) continue;
    if (!have.includes('meta_source')) db.exec(`ALTER TABLE ${table} ADD COLUMN meta_source TEXT`);
    if (!have.includes('meta_ref')) db.exec(`ALTER TABLE ${table} ADD COLUMN meta_ref TEXT`);
  }
  // Stats counts the detailed rows of a cache that can run to hundreds of MB.
  db.exec('CREATE INDEX IF NOT EXISTS idx_cvissues_detail ON cv_issues(has_detail) WHERE has_detail=1');
  migratePeopleIndex(db);
  migrateSearchIndex(db);
  backfillBuiltinCatalogs(db);
  // Pack grabs (per-series or 0-day) carry a series_id (null = whole-collection
  // 0-day pack) and kind='pack'; individual-issue grabs stay kind='issue'.
  const grabCols = db.prepare('PRAGMA table_info(grabs)').all().map((c) => c.name);
  if (grabCols.length && !grabCols.includes('series_id')) db.exec('ALTER TABLE grabs ADD COLUMN series_id INTEGER');
  if (grabCols.length && !grabCols.includes('kind')) db.exec("ALTER TABLE grabs ADD COLUMN kind TEXT NOT NULL DEFAULT 'issue'");
  // Indexer guid of the grabbed release, so a failure can blacklist that exact
  // release (not just its title) and future searches skip it.
  if (grabCols.length && !grabCols.includes('release_guid')) db.exec('ALTER TABLE grabs ADD COLUMN release_guid TEXT');
  // Media grabs (a book or audiobook for a plugin library, kind='media') carry
  // what to do with the file once it lands (JSON payload) and who asked for it
  // (ref, e.g. 'requests:12') so the asker can find its grab again.
  if (grabCols.length && !grabCols.includes('payload')) db.exec('ALTER TABLE grabs ADD COLUMN payload TEXT');
  if (grabCols.length && !grabCols.includes('ref')) db.exec('ALTER TABLE grabs ADD COLUMN ref TEXT');
  // Library type inferred by the import scan (ComicInfo's Manga tag).
  const icCols = db.prepare('PRAGMA table_info(import_candidates)').all().map((c) => c.name);
  if (icCols.length && !icCols.includes('series_type')) db.exec('ALTER TABLE import_candidates ADD COLUMN series_type TEXT');
  // Owning explicit library (candidate folder under that library's root).
  if (icCols.length && !icCols.includes('library_id')) db.exec('ALTER TABLE import_candidates ADD COLUMN library_id INTEGER');
  // Plugin import handler that produced (and will import) this candidate.
  // NULL = the core comic flow. For handler candidates `folder` holds the
  // handler's unique key (e.g. a file path) and cv_name/cv_year/cv_image carry
  // the handler's own metadata match for display.
  if (icCols.length && !icCols.includes('handler')) db.exec('ALTER TABLE import_candidates ADD COLUMN handler TEXT');
  // ---- Monitoring: a policy per series, exceptions per issue, one view ----
  // What automation fetches is a DECISION, kept apart from the FACT of a
  // missing file. series.monitor is the policy:
  //   'all'  — keep the run complete: every missing issue is wanted
  //   'new'  — only issues numbered from series.monitor_from onward
  //   'none' — nothing automatic
  // issue_picks holds per-issue exceptions (want=1 cherry-picks an issue,
  // want=0 skips one) that always beat the policy, plus who asked and why so
  // reading lists, requests and notifications can build on them. `followed`
  // is kept in sync (monitor != 'none') for plugins and the mobile apps.
  if (!cols.includes('monitor')) {
    // One transaction: the column's presence is what marks this migration
    // done, so a crash between the ALTER and the backfill must not leave the
    // column without the backfill (every followed series would read 'none').
    db.transaction(() => {
      db.exec("ALTER TABLE series ADD COLUMN monitor TEXT NOT NULL DEFAULT 'none'");
      // Existing installs: the old on/off flag maps 1:1 — automation never
      // searched unfollowed series, so nothing that was fetched stops.
      db.exec("UPDATE series SET monitor = CASE WHEN followed=1 THEN 'all' ELSE 'none' END");
    })();
  }
  if (!cols.includes('monitor_from')) db.exec('ALTER TABLE series ADD COLUMN monitor_from TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_series_monitor ON series(monitor)');
  // Renames look an issue up by its file; without this each one read the table.
  db.exec('CREATE INDEX IF NOT EXISTS idx_issues_file_path ON issues(file_path) WHERE file_path IS NOT NULL');
  // The monitored few among a huge catalog: with planner stats, the plain index
  // above (two or three distinct values) loses to a full series scan; this
  // partial one keeps the wanted_issues gate on an index walk.
  db.exec("CREATE INDEX IF NOT EXISTS idx_series_monitored ON series(monitor) WHERE monitor IN ('all','new')");
  db.exec(`CREATE TABLE IF NOT EXISTS issue_picks (
    cv_issue_id INTEGER PRIMARY KEY,
    series_id INTEGER NOT NULL,
    want INTEGER NOT NULL DEFAULT 1,
    reason TEXT,
    by_user INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_issue_picks_series ON issue_picks(series_id, want)');
  // The ONE definition of "wanted": policy, then picks, minus what's on disk.
  // Every consumer (Wanted page, automation lanes, RSS/announce watchers,
  // counts, plugins) joins this view, so none of them can drift. Recreated
  // every boot so the definition can evolve without a data migration.
  // The series gate is two index-able terms (monitor via idx_series_monitor,
  // rowid IN the picked set) so SQLite's multi-index OR walks only monitored
  // or picked series — an `OR EXISTS(...)` here probed every one of a 320k-row
  // on-demand catalog and made the automation lanes ~6× slower.
  db.exec('DROP VIEW IF EXISTS wanted_issues');
  db.exec(`CREATE VIEW wanted_issues AS
    SELECT s.id series_id, ci.comicvine_id cv_issue_id, ci.issue_number,
           CASE WHEN p.want = 1 THEN 'pick' ELSE 'policy' END why,
           p.reason, p.by_user
      FROM series s
      JOIN cv_issues ci ON ci.cv_series_id = s.cv_id
      LEFT JOIN issue_picks p ON p.cv_issue_id = ci.comicvine_id
     WHERE (s.monitor IN ('all','new') OR s.id IN (SELECT series_id FROM issue_picks WHERE want = 1))
       AND COALESCE(p.want, ${POLICY_WANTS}) = 1
       AND NOT EXISTS (SELECT 1 FROM library_files lf WHERE lf.cv_issue_id = ci.comicvine_id AND lf.valid = 1)`);
  // The Mylar integration is gone — BackIssue replaces it.
  db.exec('DROP TABLE IF EXISTS mylar_series_map');
  // The dedicated tag log was folded into the Logs page (category 'tag').
  db.exec('DROP TABLE IF EXISTS tag_log');
}

// The id blocks the built-in catalogs mint into. Used ONCE per row, to give
// records cached before meta_source existed their catalog (and, where the
// number is the catalog's own id, their meta_ref). Plugin catalogs are filled
// the same way after plugins load (metadata.js backfillPluginCatalogs).
export const BUILTIN_CATALOG_RANGES = [
  ['comicvine', 1, 10_000_000],
  ['mangadex', 10_000_000, 1_000_000_000],
  ['metron', 1_000_000_000, 1_100_000_000],
];
function backfillBuiltinCatalogs(db) {
  for (const table of ['cv_series', 'cv_issues']) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes('meta_source')) continue;
    // Rows still waiting for their catalog: normally none, so this partial
    // index stays empty and the boot-time checks below cost nothing instead
    // of a scan of the whole (hundreds of MB) cache.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_nosource ON ${table}(comicvine_id) WHERE meta_source IS NULL`);
    const pending = db.prepare(`SELECT 1 FROM ${table} WHERE meta_source IS NULL LIMIT 1`).get();
    if (!pending) continue;
    db.transaction(() => {
      for (const [name, lo, hi] of BUILTIN_CATALOG_RANGES) {
        db.prepare(`UPDATE ${table} SET meta_source=? WHERE meta_source IS NULL AND comicvine_id>=? AND comicvine_id<?`).run(name, lo, hi);
      }
      db.prepare(`UPDATE ${table} SET meta_ref=CAST(comicvine_id AS TEXT) WHERE meta_ref IS NULL AND meta_source='comicvine'`).run();
      db.prepare(`UPDATE ${table} SET meta_ref=CAST(comicvine_id - 1000000000 AS TEXT) WHERE meta_ref IS NULL AND meta_source='metron'`).run();
      // MangaDex's own id is the UUID in the record's page URL, when cached.
      for (const r of db.prepare(`SELECT comicvine_id id, site_detail_url u FROM ${table} WHERE meta_ref IS NULL AND meta_source='mangadex' AND site_detail_url LIKE '%mangadex.org/%'`).all()) {
        const m = String(r.u).match(/mangadex\.org\/(?:title|chapter)\/([0-9a-f-]{36})/i);
        if (m) db.prepare(`UPDATE ${table} SET meta_ref=? WHERE comicvine_id=?`).run(m[1], r.id);
      }
    })();
  }
}

/** The library a cached series or issue belongs to (through the series that
 *  holds it), or null when no series in the library points at it. */
export function libraryOfRecord(db, kind, id) {
  try {
    if (kind === 'issue') {
      return db.prepare('SELECT s.library_id l FROM cv_issues i JOIN series s ON s.cv_id = i.cv_series_id WHERE i.comicvine_id=? AND s.library_id IS NOT NULL LIMIT 1').get(Number(id))?.l ?? null;
    }
    return db.prepare('SELECT library_id l FROM series WHERE cv_id=? AND library_id IS NOT NULL LIMIT 1').get(Number(id))?.l ?? null;
  } catch { return null; }
}

/** A library's own metadata source list, or null when it uses the app-wide one. */
export function librarySources(db, libraryId) {
  if (libraryId == null) return null;
  try { return db.prepare('SELECT metadata_sources s FROM libraries WHERE id=?').get(Number(libraryId))?.s || null; } catch { return null; }
}

/** The catalog a cached series or issue was recorded under, or null when the
 *  row is unknown or predates any way to tell. kind: 'volume' | 'issue'. */
export function recordedCatalog(db, kind, id) {
  const table = kind === 'issue' ? 'cv_issues' : 'cv_series';
  try { return db.prepare(`SELECT meta_source FROM ${table} WHERE comicvine_id=?`).get(Number(id))?.meta_source || null; }
  catch { return null; }
}

/** Fill meta_source for rows still blank, using a classifier that knows every
 *  registered catalog's id block (plugins included). Returns rows updated. */
export function backfillCatalogs(db, classify) {
  let n = 0;
  for (const table of ['cv_series', 'cv_issues']) {
    const rows = db.prepare(`SELECT comicvine_id id FROM ${table} WHERE meta_source IS NULL`).all();
    if (!rows.length) continue;
    const upd = db.prepare(`UPDATE ${table} SET meta_source=? WHERE comicvine_id=? AND meta_source IS NULL`);
    db.transaction(() => { for (const r of rows) { const c = classify(r.id); if (c) n += upd.run(c, r.id).changes; } })();
  }
  return n;
}

export function openDb(dbPath) {
  const db = new Database(dbPath);
  initSchema(db);
  migrate(db);
  return db;
}

export function upsertSeries(db, { title, url, publisher = null, coverUrl = null }) {
  db.prepare(
    `INSERT INTO series (title, url, publisher, cover_url) VALUES (?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET title=excluded.title, cover_url=COALESCE(excluded.cover_url, cover_url)`
  ).run(title, url, publisher, coverUrl);
  return db.prepare('SELECT id FROM series WHERE url = ?').get(url).id;
}

export function upsertIssue(db, { seriesId, title, issueNumber = null, url }) {
  db.prepare(
    `INSERT INTO issues (series_id, title, issue_number, url) VALUES (?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET title=excluded.title, issue_number=excluded.issue_number`
  ).run(seriesId, title, issueNumber, url);
  return db.prepare('SELECT id FROM issues WHERE url = ?').get(url).id;
}

// `limit`/`offset` page through the title order; the per-row issue count is a
// correlated lookup, so a page never aggregates the whole catalog.
export function listSeries(db, { search, includeRestricted = true, limit = null, offset = 0 } = {}) {
  const clauses = [];
  const params = {};
  if (search) { clauses.push('s.title LIKE @q'); params.q = `%${search}%`; }
  if (!includeRestricted) clauses.push('s.restricted = 0');
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  let page = '';
  if (limit != null) { page = 'LIMIT @limit OFFSET @offset'; params.limit = limit; params.offset = offset; }
  return db.prepare(
    `SELECT s.*, (SELECT COUNT(*) FROM issues i WHERE i.series_id = s.id) AS issue_count
     FROM series s
     ${where}
     ORDER BY s.title ${page}`
  ).all(params);
}

// Candidate series for matching a comic FILE to its series by title: only the
// columns the matcher reads, and only types that hold comic files (the large
// self-described catalogs such as ebooks can never own a comic archive). The
// type index is pinned: the planner's stats can't tell that comic rows are a
// sliver of a catalog holding hundreds of thousands of books.
export function seriesTitleCandidates(db, word) {
  const types = SERIES_TYPES.filter((t) => !SELF_DESCRIBED_TYPES.has(t));
  return db.prepare(
    `SELECT id, title FROM series INDEXED BY idx_series_type WHERE type IN (${types.map(() => '?').join(',')}) AND title LIKE ?`
  ).all(...types, `%${word}%`);
}

export function setSeriesRestricted(db, id, restricted) {
  db.prepare('UPDATE series SET restricted=? WHERE id=?').run(restricted ? 1 : 0, id);
}
// Library types the CORE ships behavior for: comics (default conventions) and
// manga (chapter-aware search, RTL reading defaults). A type only belongs here
// when picking it actually changes behavior — anything else (e.g. magazines,
// planned as a plugin with schedule-driven issues) registers itself via
// registerLibraryType, which pushes into this whitelist at plugin load.
export const SERIES_TYPES = ['comic', 'manga'];
const laneParam = (type) => `lane_${SERIES_TYPES.indexOf(type)}`; // a type's own id may hold a hyphen
// Types whose series are SELF-DESCRIBED: the series row itself is the metadata
// authority (title/publisher/year/cover/description) and the issue list is the
// local `issues` table — there is no external match to make. Populated by
// registerLibraryType({ selfDescribed: true }). Collection views render these
// rows from their own columns, and the ComicVine machinery (match sweep,
// "unmatched" lane, download rollups) leaves them alone.
export const SELF_DESCRIBED_TYPES = new Set();
export function setSeriesType(db, id, type) {
  if (!SERIES_TYPES.includes(type)) throw new Error(`unknown series type "${type}"`);
  db.prepare('UPDATE series SET type=? WHERE id=?').run(type, id);
}

/* ---------- Explicit libraries ---------- */
// A library's root_folder column holds one folder PER LINE — the first is the
// default (where new comics are filed); the rest are extra scan locations.
export function libraryFolders(rootFolder) {
  return String(rootFolder || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
}
// Named containers with a behavior type (and, later, their own root folder).
// Assigning a series to a library also sets its type — one decision, so a
// library's contents always behave like the library says they do.
const TAG_PLACEMENTS = ['embed', 'sidecar'];
const normPlacement = (v) => (TAG_PLACEMENTS.includes(v) ? v : null); // anything else = use the global setting

export function createLibrary(db, { name, type = 'comic', rootFolder = null, folderPattern = null, restricted = false, tagPlacement = null }) {
  if (!String(name || '').trim()) throw new Error('a library needs a name');
  if (!SERIES_TYPES.includes(type)) throw new Error(`unknown series type "${type}"`);
  const ord = (db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 n FROM libraries').get()).n;
  return db.prepare('INSERT INTO libraries (name, type, root_folder, folder_pattern, restricted, sort_order, tag_placement) VALUES (?,?,?,?,?,?,?)')
    .run(String(name).trim(), type, rootFolder || null, folderPattern || null, restricted ? 1 : 0, ord, normPlacement(tagPlacement)).lastInsertRowid;
}
export function listLibraries(db) {
  // series_count = COLLECTION members only (followed or with files on disk) —
  // the series table also holds catalog rows the user never added, which the
  // collection views filter out; counting those made libraries look huge.
  // ONE grouped pass over series for every library's count, not a correlated
  // per-library subquery: correlated, the planner re-materialized the
  // file-owning set per library (a Bloom-filter plan measured at ~1.1s per
  // call on the live connection at 320k series — and this runs on every
  // status ping). Grouped: ~3ms, identical results.
  return db.prepare(`SELECT l.*, COALESCE(c.n, 0) series_count FROM libraries l
    LEFT JOIN (SELECT library_id, COUNT(*) n FROM series s
      WHERE s.library_id IS NOT NULL AND (s.followed=1 OR s.id IN (SELECT series_id FROM library_files WHERE valid=1))
      GROUP BY library_id) c ON c.library_id = l.id
    ORDER BY l.sort_order, l.id`).all();
}
export function getLibrary(db, id) {
  return db.prepare('SELECT * FROM libraries WHERE id=?').get(id);
}
export function updateLibrary(db, id, { name, type, rootFolder, folderPattern, restricted, sortOrder, tagPlacement, metadataSources } = {}) {
  const lib = getLibrary(db, id);
  if (!lib) throw new Error('unknown library');
  if (type != null && !SERIES_TYPES.includes(type)) throw new Error(`unknown series type "${type}"`);
  db.prepare('UPDATE libraries SET name=?, type=?, root_folder=?, folder_pattern=?, restricted=?, sort_order=?, tag_placement=? WHERE id=?').run(
    name != null && String(name).trim() ? String(name).trim() : lib.name,
    type ?? lib.type,
    rootFolder !== undefined ? (rootFolder || null) : lib.root_folder,
    folderPattern !== undefined ? (folderPattern || null) : lib.folder_pattern,
    restricted !== undefined ? (restricted ? 1 : 0) : lib.restricted,
    sortOrder ?? lib.sort_order,
    tagPlacement !== undefined ? normPlacement(tagPlacement) : lib.tag_placement, id);
  // Metadata sources: undefined = unchanged; null/'' = back to the app-wide
  // list; otherwise an ordered list of provider ids (validated by the caller).
  if (metadataSources !== undefined) {
    const v = metadataSources == null ? '' : String(metadataSources).split(',').map((x) => x.trim().toLowerCase()).filter((x) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(x));
    db.prepare('UPDATE libraries SET metadata_sources=? WHERE id=?').run(v.length ? [...new Set(v)].join(',') : null, id);
  }
  // A type change re-types the members (the library defines their behavior).
  if (type != null && type !== lib.type) db.prepare('UPDATE series SET type=? WHERE library_id=?').run(type, id);
  // A restricted flag flip re-flags the members — they ride the existing
  // mature-content permission, which every surface already enforces.
  if (restricted !== undefined && (restricted ? 1 : 0) !== lib.restricted) {
    db.prepare('UPDATE series SET restricted=? WHERE library_id=?').run(restricted ? 1 : 0, id);
  }
}
// Delete a library, never its series: members move to a surviving library
// (first comic-typed one, else the first remaining, re-typed accordingly).
// Deleting the LAST library leaves members unassigned — the pre-libraries
// state, where the startup migration would re-home them on next boot.
export function deleteLibrary(db, id) {
  const survivors = db.prepare('SELECT * FROM libraries WHERE id<>? ORDER BY sort_order, id').all(id);
  const home = survivors.find((l) => l.type === 'comic') || survivors[0] || null;
  if (home) {
    db.prepare('UPDATE series SET library_id=?, type=?, restricted=CASE WHEN ? THEN 1 ELSE restricted END WHERE library_id=?')
      .run(home.id, home.type, home.restricted ? 1 : 0, id);
  } else {
    db.prepare('UPDATE series SET library_id=NULL WHERE library_id=?').run(id);
  }
  return db.prepare('DELETE FROM libraries WHERE id=?').run(id).changes;
}
// The library new series land in by default: the first comic-typed one (the
// migration's "Comics"), else the first library at all, else none (pre-library
// installs — the startup migration adopts later).
// Types a default library may have: new series from Add, matching and imports
// are comic metadata, so they belong in a comic or manga library.
export const DEFAULT_LIBRARY_TYPES = ['comic', 'manga'];
export function defaultLibrary(db) {
  const libs = db.prepare('SELECT * FROM libraries ORDER BY sort_order, id').all();
  return libs.find((l) => l.is_default && DEFAULT_LIBRARY_TYPES.includes(l.type))
    || libs.find((l) => l.type === 'comic') || libs[0] || null;
}
/** Make a library the default home for new comic series. */
export function setDefaultLibrary(db, id) {
  const lib = getLibrary(db, id);
  if (!lib) throw new Error('unknown library');
  if (!DEFAULT_LIBRARY_TYPES.includes(lib.type)) throw new Error('only a comic or manga library can be the default');
  db.transaction(() => {
    db.prepare('UPDATE libraries SET is_default=0 WHERE is_default=1').run();
    db.prepare('UPDATE libraries SET is_default=1 WHERE id=?').run(id);
  })();
}
/** Put libraries in the given order (the sidebar and every library list
 *  follow it). Ids not named keep their relative order after the named ones. */
export function reorderLibraries(db, ids) {
  const want = [...new Set((ids || []).map(Number).filter(Number.isFinite))];
  const all = db.prepare('SELECT id FROM libraries ORDER BY sort_order, id').all().map((r) => r.id);
  const order = [...want.filter((id) => all.includes(id)), ...all.filter((id) => !want.includes(id))];
  const set = db.prepare('UPDATE libraries SET sort_order=? WHERE id=?');
  db.transaction(() => { order.forEach((id, i) => set.run(i + 1, id)); })();
}

// Move a series into a library (typing it accordingly), or out (null). A
// restricted library also flags the member restricted; moving OUT clears only
// the library-inherited flag (a restricted library → default move unhides —
// deliberate: the default library carries no restriction of its own).
// Boot-time reconciliation of which series belong to a library. A collection
// MEMBER is the same thing membershipWhere() counts at run time: monitored
// (followed=1), owns a valid file, is personally followed by ANY user (a
// series added with "monitor: none" and no files yet is exactly that — it
// was added on purpose and must keep its library across restarts), has issue
// picks, or is self-described with catalog issue rows. Everything else in the
// series table is a catalog row the user never added, which must stay
// unassigned. Returns { stripped, adopted } for the boot log.
export function reconcileLibraryMembers(db) {
  const selfTypes = [...SELF_DESCRIBED_TYPES];
  const quoted = selfTypes.map((t) => `'${String(t).replace(/'/g, "''")}'`).join(',');
  const selfMember = selfTypes.length
    ? ` OR (series.type IN (${quoted}) AND EXISTS(SELECT 1 FROM issues i WHERE i.series_id=series.id))`
    : '';
  const MEMBER = `(followed=1
    OR EXISTS(SELECT 1 FROM library_files lf WHERE lf.series_id=series.id AND lf.valid=1)
    OR EXISTS(SELECT 1 FROM user_follows uf WHERE uf.series_id=series.id)
    OR EXISTS(SELECT 1 FROM issue_picks ip WHERE ip.series_id=series.id AND ip.want=1)${selfMember})`;
  // Corrective: an earlier migration adopted every row — strip non-members.
  const stripped = db.prepare(`UPDATE series SET library_id=NULL WHERE library_id IS NOT NULL AND NOT ${MEMBER}`).run().changes;
  // Unassigned members join the first comic library so the per-library sidebar
  // entries cover the whole collection. Self-described series get their library
  // from cataloging (their own type's library), never this comic-library sweep.
  const home = listLibraries(db).find((l) => l.type === 'comic') || listLibraries(db)[0];
  let adopted = 0;
  if (home) {
    const notSelf = selfTypes.length ? ` AND series.type NOT IN (${quoted})` : '';
    adopted = db.prepare(`UPDATE series SET library_id=? WHERE library_id IS NULL AND ${MEMBER}${notSelf}`).run(home.id).changes;
  }
  return { stripped, adopted, home };
}

export function assignSeriesLibrary(db, seriesId, libraryId) {
  const prev = db.prepare('SELECT library_id FROM series WHERE id=?').get(seriesId);
  if (libraryId == null) {
    const prevLib = prev?.library_id ? getLibrary(db, prev.library_id) : null;
    db.prepare('UPDATE series SET library_id=NULL WHERE id=?').run(seriesId);
    if (prevLib?.restricted) db.prepare('UPDATE series SET restricted=0 WHERE id=?').run(seriesId);
    return;
  }
  const lib = getLibrary(db, libraryId);
  if (!lib) throw new Error('unknown library');
  db.prepare('UPDATE series SET library_id=?, type=?, restricted=CASE WHEN ? THEN 1 ELSE restricted END WHERE id=?')
    .run(lib.id, lib.type, lib.restricted ? 1 : 0, seriesId);
  // Leaving a restricted library for an unrestricted one clears the inherited flag.
  if (!lib.restricted && prev?.library_id) {
    const prevLib = getLibrary(db, prev.library_id);
    if (prevLib?.restricted) db.prepare('UPDATE series SET restricted=0 WHERE id=?').run(seriesId);
  }
}
export function isSeriesRestricted(db, id) {
  const r = db.prepare('SELECT restricted FROM series WHERE id=?').get(id);
  return !!(r && r.restricted);
}

/** Ids of every restricted series — for filtering joined rows (queue, history)
 *  on surfaces serving viewers without library.restricted. */
export function restrictedSeriesIds(db) {
  return new Set(db.prepare('SELECT id FROM series WHERE restricted=1').all().map((r) => r.id));
}

/** Does this ComicVine issue belong to a restricted series in the library?
 *  Guards direct-by-id issue lookups (list surfaces are filtered separately). */
export function isCvIssueRestricted(db, cvIssueId) {
  const r = db.prepare(
    'SELECT 1 x FROM cv_issues ci JOIN series s ON s.cv_id = ci.cv_series_id WHERE ci.comicvine_id=? AND s.restricted=1',
  ).get(cvIssueId);
  return !!r;
}

/** Issues in the collection that credit a person, or that a character or team
 *  appears in. Both ComicVine's arrays and Metron's are searched: ComicVine
 *  carries characters for about 6% of issues, so on an older library Metron is
 *  often the only one that has them.
 *
 *  `kind` is 'creator' | 'character' | 'team'. Matching is exact on the name —
 *  these come from chips the user clicked, not free text, so a LIKE would only
 *  add false positives. Restricted series are filtered the same way every other
 *  surface filters them.
 */
export function issuesFeaturing(db, { kind, name, includeRestricted = false } = {}) {
  if (!PEOPLE_SOURCES[kind] || !name) return [];
  // Driven by the people index (kind, name); a CV-sourced role wins over a
  // Metron one when both name the person. Until the index's first fill has
  // finished, fall back to scanning the credit JSON of every issue.
  const people = peopleIndexReady(db) ? 'cv_issue_people' : `(${peopleSelect('ci2', 'cv_issues ci2, ', [kind])})`;
  const hitSql = `
      SELECT ci.comicvine_id AS cv_issue_id, ci.issue_number, ci.name AS title,
             ci.cover_date, ci.image_url, ci.cv_series_id,
             COALESCE(MAX(CASE WHEN p.src = 0 THEN p.role END), MAX(p.role)) AS role
        FROM ${people} p JOIN cv_issues ci ON ci.comicvine_id = p.cv_issue_id
       WHERE p.kind = @kind AND p.name = @name
       GROUP BY ci.comicvine_id`;
  const rows = db.prepare(`
    WITH hit AS (${hitSql})
    SELECT h.cv_issue_id, h.issue_number, h.title, h.cover_date, h.image_url, h.role,
           s.id AS series_id, COALESCE(cs.name, s.title) AS series, s.year AS series_year,
           EXISTS (SELECT 1 FROM library_files lf WHERE lf.cv_issue_id = h.cv_issue_id AND lf.valid = 1) AS owned
      FROM hit h
      LEFT JOIN series s ON s.cv_id = h.cv_series_id
      LEFT JOIN cv_series cs ON cs.comicvine_id = h.cv_series_id
     WHERE (@includeRestricted OR COALESCE(s.restricted, 0) = 0)
     GROUP BY h.cv_issue_id
     ORDER BY owned DESC, h.cover_date, h.cv_issue_id`)
    // No cap: a prolific creator legitimately has hundreds of issues here
    // (843 is the busiest in a 42k-row library, and that grows as metadata is
    // filled in). Truncating silently would quietly lie about the collection;
    // the caller windows the list instead so the DOM stays small.
    .all({ kind, name: String(name), includeRestricted: includeRestricted ? 1 : 0 });
  return rows.map((r) => ({ ...r, owned: !!r.owned }));
}

// Where each kind of person lives on a cv_issues row: [column, JSON path of
// the name, source rank (0 = the primary catalog, 1 = enrichment)].
const PEOPLE_SOURCES = {
  creator: [['credits', '$.name', 0], ['metron_credits', '$.creator', 1]],
  character: [['character_credits', '$.name', 0], ['metron_characters', '$.name', 1]],
  team: [['team_credits', '$.name', 0], ['metron_teams', '$.name', 1]],
};
const PEOPLE_COLS = Object.values(PEOPLE_SOURCES).flat().map(([c]) => c);

// SELECT of every (kind, name, issue, role, src) for the cv_issues row `row`
// (NEW in a trigger; `ci` with from = 'cv_issues ci, ' for a backfill).
// Malformed JSON and non-object entries are skipped rather than aborting the write.
function peopleSelect(row, from = '', kinds = Object.keys(PEOPLE_SOURCES), extra = '') {
  return kinds.flatMap((kind) => PEOPLE_SOURCES[kind].map(([col, path, src]) => {
    const role = col === 'credits' ? "json_extract(j.value,'$.role')"
      : col === 'metron_credits' ? "(SELECT group_concat(json_extract(r.value,'$.name'), ', ') FROM json_each(CASE WHEN json_type(j.value,'$.role') = 'array' THEN json_extract(j.value,'$.role') END) r)"
      : 'NULL';
    return `SELECT '${kind}' AS kind, json_extract(j.value, '${path}') AS name, ${row}.comicvine_id AS cv_issue_id, ${role} AS role, ${src} AS src
      FROM ${from}json_each(CASE WHEN json_valid(${row}.${col}) THEN ${row}.${col} END) j
     WHERE j.type = 'object' AND json_extract(j.value, '${path}') IS NOT NULL${extra ? ` AND ${extra}` : ''}`;
  })).join(' UNION ALL ');
}

// cv_issue_people: one row per person credited on / appearing in an issue,
// indexed by (kind, name) so a creator or character chip is a lookup. Triggers
// keep it in step with every write to the credit columns, whatever the path.
function migratePeopleIndex(db) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cv_issue_people'").get();
  const cvi = db.prepare('PRAGMA table_info(cv_issues)').all().map((c) => c.name);
  if (!PEOPLE_COLS.every((c) => cvi.includes(c))) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS cv_issue_people (
      kind TEXT NOT NULL, name TEXT NOT NULL, cv_issue_id INTEGER NOT NULL, role TEXT, src INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS idx_people_kind_name ON cv_issue_people(kind, name);
    CREATE INDEX IF NOT EXISTS idx_people_issue ON cv_issue_people(cv_issue_id);
    DROP TRIGGER IF EXISTS trg_people_ins;
    DROP TRIGGER IF EXISTS trg_people_upd;
    DROP TRIGGER IF EXISTS trg_people_del;
    CREATE TRIGGER trg_people_ins AFTER INSERT ON cv_issues BEGIN
      INSERT INTO cv_issue_people (kind, name, cv_issue_id, role, src) ${peopleSelect('NEW')};
    END;
    CREATE TRIGGER trg_people_upd AFTER UPDATE OF ${PEOPLE_COLS.join(', ')}, comicvine_id ON cv_issues BEGIN
      DELETE FROM cv_issue_people WHERE cv_issue_id = OLD.comicvine_id;
      INSERT INTO cv_issue_people (kind, name, cv_issue_id, role, src) ${peopleSelect('NEW')};
    END;
    CREATE TRIGGER trg_people_del AFTER DELETE ON cv_issues BEGIN
      DELETE FROM cv_issue_people WHERE cv_issue_id = OLD.comicvine_id;
    END;`);
  // First boot with the index: what's already cached is filled in afterwards,
  // in the background (backfillPeopleIndex). The cursor row marks it pending.
  db.exec('CREATE TABLE IF NOT EXISTS cv_issue_people_fill (next_id INTEGER)');
  if (!exists) {
    const lo = db.prepare('SELECT MIN(comicvine_id) AS lo FROM cv_issues').get().lo;
    if (lo != null) db.prepare('INSERT INTO cv_issue_people_fill (next_id) VALUES (?)').run(lo - 1);
  }
}

const peopleReady = new WeakSet();
function peopleIndexReady(db) {
  if (peopleReady.has(db)) return true;
  let pending = true;
  try { pending = !!db.prepare('SELECT 1 FROM cv_issue_people_fill').get(); } catch { /* no index on this db */ }
  if (!pending) peopleReady.add(db);
  return !pending;
}

// Fill the people index from issues cached before it existed: a few hundred
// issues per transaction, yielding between them (a big catalog takes a while
// and must not freeze the server). Resumes from its cursor after a restart.
export async function backfillPeopleIndex(db, { chunk = 500 } = {}) {
  const cursor = () => db.prepare('SELECT next_id FROM cv_issue_people_fill').get()?.next_id;
  const insert = db.prepare(`INSERT INTO cv_issue_people (kind, name, cv_issue_id, role, src)
    ${peopleSelect('ci', 'cv_issues ci, ', undefined, 'ci.comicvine_id > @lo AND ci.comicvine_id <= @hi')}`);
  let from;
  try { from = cursor(); } catch { return; }
  while (from != null) {
    const hi = db.prepare('SELECT MAX(comicvine_id) AS hi FROM (SELECT comicvine_id FROM cv_issues WHERE comicvine_id > ? ORDER BY comicvine_id LIMIT ?)').get(from, chunk).hi;
    db.transaction(() => {
      if (hi == null) { db.exec('DELETE FROM cv_issue_people_fill'); return; }
      // Rows the triggers already wrote for this range are replaced, not doubled.
      db.prepare('DELETE FROM cv_issue_people WHERE cv_issue_id > ? AND cv_issue_id <= ?').run(from, hi);
      insert.run({ lo: from, hi });
      db.prepare('UPDATE cv_issue_people_fill SET next_id=?').run(hi);
    })();
    from = hi;
    await new Promise((r) => setImmediate(r));
  }
}

export function listIssues(db, { seriesId, status } = {}) {
  const clauses = [];
  const params = {};
  if (seriesId != null) { clauses.push('series_id = @seriesId'); params.seriesId = seriesId; }
  if (status) { clauses.push('status = @status'); params.status = status; }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM issues ${where} ORDER BY id`).all(params);
}

export function setIssueStatus(db, issueId, status, { filePath = null, error = null } = {}) {
  db.prepare('UPDATE issues SET status=?, file_path=?, error=? WHERE id=?')
    .run(status, filePath, error, issueId);
}

export function queueIssues(db, issueIds) {
  const stmt = db.prepare(
    `UPDATE issues SET status='queued' WHERE id=? AND status NOT IN ('done','downloading','grabbed')`
  );
  const tx = db.transaction((ids) => ids.forEach((id) => stmt.run(id)));
  tx(issueIds);
}

export function getIssueById(db, id) {
  return db.prepare('SELECT * FROM issues WHERE id=?').get(id);
}

// A "grab" is a deferred download handed to an external client (usenet). We
// remember which issue it maps to and the client's own id so the background
// monitor can match completed downloads back to the right issue — even across
// an app restart.
// A guid must reach SQL as a string or null — an object passed positionally is
// read by better-sqlite3 as a NAMED-parameter bag, shrinking the anonymous arg
// list ("Too few parameter values were provided"). Sources normally hand us
// strings, but a malformed indexer response can leak other shapes.
const guidStr = (g) => (typeof g === 'string' && g) || (typeof g === 'number' ? String(g) : null);

export function recordGrab(db, { issueId = 0, source, client = null, downloadId = null, category = null, title = null, seriesId = null, kind = 'issue', releaseGuid = null, payload = null, ref = null }) {
  // issue_id is NOT NULL in the schema; pack and media grabs have no single issue → 0 sentinel.
  return db.prepare(
    `INSERT INTO grabs (issue_id, source, client, download_id, category, title, series_id, kind, release_guid, payload, ref) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(issueId ?? 0, source, client, downloadId != null ? String(downloadId) : null, category, title, seriesId, kind, guidStr(releaseGuid),
    payload == null ? null : JSON.stringify(payload), ref == null ? null : String(ref)).lastInsertRowid;
}

/** A grab's JSON payload, parsed ({} when absent or unreadable). */
export function grabPayload(grab) {
  try { return grab?.payload ? JSON.parse(grab.payload) : {}; } catch { return {}; }
}

/** Media grabs (a book or audiobook for a plugin library) still on a client. */
export function activeMediaGrabs(db) {
  return db.prepare("SELECT * FROM grabs WHERE kind='media' AND status='active' ORDER BY id").all();
}

/** The grabs filed under a ref ('requests:12'), newest first — so the asker
 *  can show "downloading from usenet" or "failed: …" against its own row. */
export function grabsByRef(db, ref, { limit = 5 } = {}) {
  return db.prepare('SELECT * FROM grabs WHERE ref=? ORDER BY id DESC LIMIT ?').all(String(ref), limit);
}

// Normalize a release title to a stable comparison key: lowercase, drop a comic
// extension, and reduce everything non-alphanumeric to single spaces. Two ways
// of writing the same scene release ("Series 005 (2020).cbz" vs
// "Series.005.2020") collapse to the same key. Used by both the blacklist store
// and the search filter — they MUST normalize identically.
export function normReleaseTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\.(cbz|cbr|cb7|cbt|pdf|nzb)$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Does this import error mean the downloaded CONTENT is bad (damaged archive,
// wrong bytes) — as opposed to a transient problem (paths, permissions, an
// unreachable client)? Content failures are deterministic: the same release
// fails the same way every retry, so it belongs on the blacklist.
export function isCorruptContentError(e) {
  return /archive header|data are damaged|not RAR archive|corrupt|invalid zip|incomplete PDF|end of central directory|too large to unpack/i
    .test(String(e?.message || e || ''));
}

// Record a release that failed to download so it isn't auto-grabbed again.
// Deduplicated on (source, guid, title_norm) so the same dud failing twice
// doesn't pile up rows.
export function blacklistRelease(db, { source, guid = null, title = null, issueId = null, reason = null }) {
  guid = guidStr(guid);
  const titleNorm = title ? normReleaseTitle(title) : null;
  if (!guid && !titleNorm) return; // nothing to key on
  const dup = db.prepare(
    `SELECT 1 FROM release_blacklist WHERE source=? AND IFNULL(guid,'')=IFNULL(?,'') AND IFNULL(title_norm,'')=IFNULL(?,'') LIMIT 1`
  ).get(source, guid || null, titleNorm || null);
  if (dup) return;
  db.prepare(
    `INSERT INTO release_blacklist (source, guid, title_norm, issue_id, reason) VALUES (?,?,?,?,?)`
  ).run(source, guid || null, titleNorm || null, issueId ?? null, reason ? String(reason).slice(0, 500) : null);
}

// Load the blacklist for a source as fast-lookup sets the search filter checks
// each candidate against (by guid and by normalized title).
export function loadReleaseBlacklist(db, source) {
  const rows = db.prepare(`SELECT guid, title_norm FROM release_blacklist WHERE source=?`).all(source);
  const guids = new Set(), titles = new Set();
  for (const r of rows) { if (r.guid) guids.add(r.guid); if (r.title_norm) titles.add(r.title_norm); }
  return { guids, titles };
}

// Blacklisted releases for the management view — most recent first, with the
// series/issue they were grabbed for resolved for a friendly label. The stored
// grab title is the human-readable release name; title_norm is the match key.
export function listBlacklist(db, { limit = 200, offset = 0 } = {}) {
  const rows = db.prepare(`
    SELECT b.id, b.source, b.title_norm, b.reason, b.created_at, b.issue_id,
           g.title, i.issue_number, i.series_id,
           COALESCE(cv.name, s.title) AS series_title
      FROM release_blacklist b
      LEFT JOIN issues i ON i.id = b.issue_id
      LEFT JOIN series s ON s.id = i.series_id
      LEFT JOIN cv_series cv ON cv.comicvine_id = s.cv_id
      LEFT JOIN grabs g ON g.id = (
        SELECT gg.id FROM grabs gg WHERE gg.issue_id = b.issue_id AND gg.source = b.source
        ORDER BY gg.id DESC LIMIT 1)
     ORDER BY b.id DESC LIMIT ? OFFSET ?`).all(limit, offset);
  const total = db.prepare('SELECT COUNT(*) n FROM release_blacklist').get().n;
  return { rows, total };
}

// Remove one blacklist entry (lets that release be auto-grabbed again).
// Without `restricted`, entries of series the caller can't see are left alone.
const blacklistVisible = (restricted) => (restricted ? '1' : 'NOT EXISTS (SELECT 1 FROM issues i JOIN series s ON s.id = i.series_id WHERE i.id = release_blacklist.issue_id AND s.restricted = 1)');
export function deleteBlacklistEntry(db, id, { restricted = true } = {}) {
  return db.prepare(`DELETE FROM release_blacklist WHERE id=? AND ${blacklistVisible(restricted)}`).run(id).changes;
}

// Empty the whole blacklist.
export function clearBlacklist(db, { restricted = true } = {}) {
  return db.prepare(`DELETE FROM release_blacklist WHERE ${blacklistVisible(restricted)}`).run().changes;
}

// Has this exact pack (by title) already been grabbed and not failed? Used to
// avoid re-grabbing the same 0-day week every scheduled run.
export function packGrabbed(db, title) {
  return !!db.prepare("SELECT 1 FROM grabs WHERE kind='pack' AND title=? AND status!='failed' LIMIT 1").get(title);
}

// Scheduler persistence: when each scheduled task last ran, surviving restarts —
// so a reboot doesn't re-fire everything, and a missed window catches up once.
export function getScheduleLastRun(db, key) {
  return db.prepare('SELECT last_run FROM schedule_state WHERE key=?').get(key)?.last_run ?? null;
}
export function setScheduleLastRun(db, key, ts) {
  db.prepare('INSERT INTO schedule_state (key, last_run) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET last_run=excluded.last_run').run(key, ts);
}

// One row per imported issue — the History page's data. Written by finishImport,
// which every import path goes through (queue downloads, monitor, packs).
export function recordImport(db, { seriesId = null, seriesTitle = null, issueTitle = null, issueNumber = null, cvIssueId = null, source = null, path = null }) {
  db.prepare(`INSERT INTO import_history (ts, series_id, series_title, issue_title, issue_number, cv_issue_id, source, path)
    VALUES (?,?,?,?,?,?,?,?)`).run(Date.now(), seriesId, seriesTitle, issueTitle, issueNumber, cvIssueId, source, path);
}

// Wanted = the wanted_issues view (the series' monitoring policy, then its
// per-issue picks, minus what's on disk) — see the schema notes. `scope`:
//   'wanted' (default) — what automation goes after; rows carry why/reason.
//   'gaps'   — every missing issue of every collection series, wanted or not,
//              each flagged `wanted` — the honest "what's missing" view.
// `queue_status` carries the in-flight state (queued/grabbed/failed…) when the
// issue has already been sent for download, so the page can show a badge
// instead of a Download button. `sort`: series | newest | oldest | most | fewest.
// The full-set COUNT behind the Wanted badge and pager is the expensive half of
// a page, and the page re-polls every few seconds. The count is reused until
// the database changes at all (a write on this connection or another one), so
// it is never stale; a quiet library answers the poll from memory.
const wantedTotals = new WeakMap(); // db → Map(key → { version, n })
// Changes whenever anything is written to the database, by this connection or
// another one: a cache keyed on it can never serve a stale answer.
export function dbVersion(db) {
  return `${db.pragma('data_version', { simple: true })}:${db.prepare('SELECT total_changes() AS t').get().t}`;
}
function wantedTotal(db, sql, args) {
  let cache = wantedTotals.get(db);
  if (!cache) { cache = new Map(); wantedTotals.set(db, cache); }
  const version = dbVersion(db);
  const key = sql + JSON.stringify(args);
  const hit = cache.get(key);
  if (hit && hit.version === version) return hit.n;
  const n = db.prepare(sql).get(args).n;
  if (cache.size > 100) cache.clear();
  cache.set(key, { version, n });
  return n;
}

export function listWantedIssues(db, { limit = 200, offset = 0, scope = 'wanted', sort = 'series', followedOnly = false, userFollowedOnly = false, hideUnreleased = false, releasedWithinDays = 0, lane = null, search = '', includeRestricted = true, userId = 0, withTotal = true } = {}) {
  // Two DISTINCT "follow" systems meet here:
  //  - the monitoring policy (series.monitor, legacy `followed`) is GLOBAL —
  //    it is what the automation lanes and the RSS/announce watchers fetch, and
  //    the 'wanted' scope already applies it. `followedOnly` is accepted for
  //    compatibility and is a no-op.
  //  - user_follows = the per-user ☆ star. `userFollowedOnly` filters on it
  //    and is what the Wanted page's "Following" chip + the row badges use.
  // They must never be conflated: making the global one per-user once emptied
  // the auto-grab index (no user → no matches → automation silently stopped).
  void followedOnly;
  const gaps = scope === 'gaps';
  const conds = [
    `NOT EXISTS (SELECT 1 FROM library_files lf2 WHERE lf2.cv_issue_id = ci.comicvine_id AND lf2.valid=1)`,
  ];
  // Gaps: a collection series = monitored, owns a file, or has a pick.
  if (gaps) conds.unshift(`(s.monitor IN ('all','new') OR s.id IN (SELECT series_id FROM library_files WHERE valid=1)
      OR s.id IN (SELECT series_id FROM issue_picks WHERE want=1))`);
  const args = { uid: userId };
  if (!includeRestricted) conds.push('s.restricted = 0');
  if (userFollowedOnly) conds.push('EXISTS(SELECT 1 FROM user_follows uf WHERE uf.series_id = s.id AND uf.user_id = @uid)');
  // Best-effort: most cached issues have no cover date (volume stubs don't carry
  // one), so this only hides issues we KNOW are future-dated — honest, not complete.
  if (hideUnreleased) conds.push(`NOT (ci.cover_date IS NOT NULL AND date(ci.cover_date) > date('now'))`);
  // Only issues RELEASED within the last N days (store date first — that's the
  // real shelf date; cover dates run weeks ahead). Requires a known, non-future
  // date, so this is a strict subset: the "new releases" lane, not the backlog.
  if (releasedWithinDays > 0) {
    conds.push(`COALESCE(ci.store_date, ci.cover_date) IS NOT NULL
      AND date(COALESCE(ci.store_date, ci.cover_date)) >= date('now', @recentSince)
      AND date(COALESCE(ci.store_date, ci.cover_date)) <= date('now')`);
    args.recentSince = `-${Math.floor(releasedWithinDays)} days`;
  }
  // What an automatic search may pick up, chosen before the limit: rows it has
  // to pass over would otherwise fill the page, and those after them never get
  // a turn. 'new' = never queued; 'retry' = that, or parked, or failed.
  const status = "COALESCE((SELECT i.status FROM issues i WHERE i.url = 'cvissue:' || ci.comicvine_id), '')";
  if (lane) conds.push(`${status} IN (${lane === 'retry' ? "'', 'pending', 'failed'" : "''"})`);
  if (search) { conds.push('COALESCE(cv.name, s.title) LIKE @q'); args.q = `%${search}%`; }
  // Per-series counts only when a sort needs them (one grouped pass).
  const bySeries = sort === 'most' || sort === 'fewest';
  const cte = !bySeries ? '' : gaps
    ? `WITH sm AS (SELECT s.id series_id, COUNT(*) n FROM series s JOIN cv_issues ci ON ci.cv_series_id = s.cv_id
         WHERE NOT EXISTS (SELECT 1 FROM library_files lf WHERE lf.cv_issue_id = ci.comicvine_id AND lf.valid=1) GROUP BY s.id) `
    : 'WITH sm AS (SELECT series_id, COUNT(*) n FROM wanted_issues GROUP BY series_id) ';
  const smJoin = bySeries ? 'LEFT JOIN sm ON sm.series_id = s.id' : '';
  const from = gaps
    ? `FROM series s
    JOIN cv_series cv ON cv.comicvine_id = s.cv_id
    JOIN cv_issues ci ON ci.cv_series_id = s.cv_id
    LEFT JOIN wanted_issues w ON w.series_id = s.id AND w.cv_issue_id = ci.comicvine_id
    ${smJoin}
    WHERE ${conds.join(' AND ')}`
    : `FROM wanted_issues w
    JOIN series s ON s.id = w.series_id
    JOIN cv_series cv ON cv.comicvine_id = s.cv_id
    JOIN cv_issues ci ON ci.comicvine_id = w.cv_issue_id
    ${smJoin}
    WHERE ${conds.join(' AND ')}`;
  const num = 'CAST(ci.issue_number AS REAL), ci.issue_number';
  const rel = 'COALESCE(ci.store_date, ci.cover_date)';
  const ORDERS = {
    series: `ORDER BY series_title, ${num}`,
    newest: `ORDER BY (${rel} IS NULL), ${rel} DESC, series_title, ${num}`,
    oldest: `ORDER BY (${rel} IS NULL), ${rel} ASC, series_title, ${num}`,
    most: `ORDER BY COALESCE(sm.n, 0) DESC, series_title, ${num}`,
    fewest: `ORDER BY COALESCE(sm.n, 0) ASC, series_title, ${num}`,
  };
  // Failed ones last and in no fixed order, so the same few never take every run.
  const order = lane === 'retry' ? `ORDER BY ${status} = 'failed', random()` : ORDERS[sort] || ORDERS.series;
  // better-sqlite3 rejects unused named params: the COUNT only knows @uid
  // when the Following filter put it in the WHERE.
  const totalArgs = { ...args };
  if (!from.includes('@uid')) delete totalArgs.uid;
  const total = withTotal ? wantedTotal(db, `${cte}SELECT COUNT(*) n ${from}`, totalArgs) : null;
  const items = db.prepare(`${cte}SELECT s.id series_id, COALESCE(cv.name, s.title) series_title, s.monitor, s.monitor_from,
      EXISTS(SELECT 1 FROM user_follows uf WHERE uf.series_id = s.id AND uf.user_id = @uid) followed,
      cv.image_url series_cover, cv.start_year series_year, s.type series_type,
      ci.comicvine_id cv_issue_id, ci.issue_number, ci.name issue_name, ci.cover_date, ci.store_date,
      (SELECT i.status FROM issues i WHERE i.url = 'cvissue:' || ci.comicvine_id) queue_status,
      ${gaps ? '(w.cv_issue_id IS NOT NULL)' : '1'} wanted, w.why, w.reason
    ${from}
    ${order}
    LIMIT @limit OFFSET @offset`).all({ ...args, limit, offset });
  return { items, total };
}

// Newest-first page of the import history (+ the distinct sources for the filter
// chips — derived from the data so core stays source-agnostic).
export function listImportHistory(db, { limit = 200, offset = 0, source = null } = {}) {
  const where = source ? 'WHERE source=?' : '';
  const args = source ? [source] : [];
  const total = db.prepare(`SELECT COUNT(*) n FROM import_history ${where}`).get(...args).n;
  const items = db.prepare(`SELECT * FROM import_history ${where} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const sources = db.prepare('SELECT DISTINCT source FROM import_history WHERE source IS NOT NULL ORDER BY source').all().map((r) => r.source);
  return { items, total, sources };
}

export function activeGrabs(db) {
  return db.prepare(`SELECT * FROM grabs WHERE status='active' ORDER BY id`).all();
}

// Active PACK grabs (0-day / per-series) for the queue drawer — they have no
// issue rows, so the plain queue can't show them.
export function activePackGrabs(db) {
  return db.prepare(`SELECT g.id, g.title, g.source, g.series_id,
      COALESCE(cv.name, s.title) series_title
    FROM grabs g
    LEFT JOIN series s ON s.id = g.series_id
    LEFT JOIN cv_series cv ON cv.comicvine_id = s.cv_id
    WHERE g.status='active' AND g.kind='pack' ORDER BY g.id`).all();
}

export function getGrab(db, id) {
  return db.prepare('SELECT * FROM grabs WHERE id=?').get(id);
}

// Failed grabs, newest first — the durable "what failed and why" record for
// the History page (queue rows clear; this doesn't).
export function listFailedGrabs(db, { limit = 200, offset = 0 } = {}) {
  const rows = db.prepare(`
    SELECT g.id, g.title, g.source, g.error, g.grabbed_at, i.issue_number, i.series_id,
           COALESCE(cv.name, s.title) AS series_title
      FROM grabs g
      LEFT JOIN issues i ON i.id = g.issue_id
      LEFT JOIN series s ON s.id = i.series_id
      LEFT JOIN cv_series cv ON cv.comicvine_id = s.cv_id
     WHERE g.status = 'failed'
     ORDER BY g.id DESC LIMIT ? OFFSET ?`).all(limit, offset);
  const total = db.prepare("SELECT COUNT(*) n FROM grabs WHERE status='failed'").get().n;
  return { rows, total };
}

// Pack grabs an in-app source was downloading itself live only in that
// process: after a restart nothing resumes them, so they would sit "active"
// forever. Grabs handed to a download client (`clientSources`) are left for
// the monitor, which picks them back up. Returns how many were failed.
export function failInterruptedPackGrabs(db, clientSources = []) {
  const ph = clientSources.map(() => '?').join(',');
  return db.prepare(`UPDATE grabs SET status='failed', error='app restarted mid-run'
    WHERE status='active' AND kind='pack'${clientSources.length ? ` AND source NOT IN (${ph})` : ''}`).run(...clientSources).changes;
}

export function setGrabStatus(db, id, status, { error = null, importedAt = null } = {}) {
  db.prepare(`UPDATE grabs SET status=?, error=?, imported_at=COALESCE(?, imported_at) WHERE id=?`)
    .run(status, error, importedAt, id);
}

export function getNextQueued(db) {
  return db.prepare(`SELECT * FROM issues WHERE status='queued' ORDER BY id LIMIT 1`).get();
}

// Atomically claim the next queued issue (mark it 'downloading') and return it,
// so multiple concurrent download workers never grab the same issue.
export function claimNextQueued(db) {
  const tx = db.transaction(() => {
    const row = db.prepare(`SELECT * FROM issues WHERE status='queued' ORDER BY id LIMIT 1`).get();
    if (!row) return undefined;
    db.prepare("UPDATE issues SET status='downloading' WHERE id=?").run(row.id);
    return row;
  });
  return tx();
}

export function countByStatus(db) {
  const rows = db.prepare(`SELECT status, COUNT(*) n FROM issues GROUP BY status`).all();
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

export function getSeriesTitleById(db, id) {
  return db.prepare('SELECT title FROM series WHERE id=?').get(id)?.title;
}

export function getSeriesById(db, id) {
  return db.prepare('SELECT * FROM series WHERE id=?').get(id);
}

export function getSeriesByUrl(db, url) {
  return db.prepare('SELECT * FROM series WHERE url = ?').get(url);
}

// A file → ComicVine issue assignment made by hand. The scanner reads a
// number from the tag, then the filename; when neither is right (or there),
// the person who knows the book says which issue it is, and that sticks
// through rescans, re-matches and metadata refreshes until cleared.
export function setFileIssueOverride(db, path, cvIssueId) {
  db.prepare("INSERT INTO file_issue_overrides (path, cv_issue_id, created_at) VALUES (?, ?, datetime('now')) ON CONFLICT(path) DO UPDATE SET cv_issue_id=excluded.cv_issue_id, created_at=excluded.created_at")
    .run(path, Number(cvIssueId));
}
export function getFileIssueOverride(db, path) {
  const r = db.prepare('SELECT cv_issue_id FROM file_issue_overrides WHERE path = ?').get(path);
  return r ? r.cv_issue_id : undefined;
}
/** path → cv_issue_id for every assigned file of one series. */
export function fileIssueOverridesForSeries(db, seriesId) {
  const rows = db.prepare('SELECT o.path, o.cv_issue_id FROM file_issue_overrides o JOIN library_files f ON f.path = o.path WHERE f.series_id = ?').all(seriesId);
  return new Map(rows.map((r) => [r.path, r.cv_issue_id]));
}
export function clearFileIssueOverride(db, path) {
  return db.prepare('DELETE FROM file_issue_overrides WHERE path = ?').run(path).changes;
}

/** A comic file was moved or converted from one path to another: its index row,
 *  the issue's recorded file and a match made by hand all move with it, or none
 *  does. A row left at `to` belonged to a file that is gone, unless `keep`: then
 *  the file at `to` is a copy with a row of its own, and it stays. It takes over
 *  a match made by hand when it has none itself. */
export function moveLibraryFile(db, from, to, { keep = false } = {}) {
  if (from === to) return;
  db.transaction(() => {
    const stay = keep && !!getLibraryFile(db, to);
    // Kept, `to` also keeps an assignment made by hand while the index had lost sight of it.
    const hand = keep && getFileIssueOverride(db, to);
    if (!stay && !hand) db.prepare('DELETE FROM file_issue_overrides WHERE path=?').run(to);
    else if (stay && getFileIssueOverride(db, from) && !getFileIssueOverride(db, to)) {
      const f = getLibraryFile(db, from);
      if (f) db.prepare('UPDATE library_files SET series_id=?, issue_id=?, cv_issue_id=? WHERE path=?').run(f.series_id, f.issue_id, f.cv_issue_id, to);
    }
    // The copy that stays is another issue's: what `from` was downloaded for is missing again.
    const [a, b] = [getLibraryFile(db, from)?.cv_issue_id, hand || (stay && getLibraryFile(db, to)?.cv_issue_id)];
    if (a && b && a !== b) db.prepare("UPDATE issues SET status='pending', file_path=NULL WHERE file_path=? AND status='done'").run(from);
    db.prepare('DELETE FROM library_files WHERE path=?').run(stay ? from : to);
    db.prepare('UPDATE library_files SET path=?, dir=?, name=? WHERE path=?').run(to, path.dirname(to), path.basename(to), from);
    db.prepare('UPDATE issues SET file_path=? WHERE file_path=?').run(to, from);
    db.prepare(`UPDATE OR ${stay || hand ? 'IGNORE' : 'REPLACE'} file_issue_overrides SET path=? WHERE path=?`).run(to, from);
    if (stay || hand) db.prepare('DELETE FROM file_issue_overrides WHERE path=?').run(from);
    if (!stay && hand) db.prepare('UPDATE library_files SET cv_issue_id=? WHERE path=?').run(hand, to);
  })();
}

// --- Library health index ---
export function upsertLibraryFile(db, r) {
  // series_id/issue_id are NOT touched on conflict — the link is preserved across
  // re-indexes and set explicitly via linkLibraryFile.
  db.prepare(`INSERT INTO library_files
    (path,dir,name,size,mtime,page_count,has_metadata,ci_series,ci_number,ci_volume,ci_title,series_id,issue_id,valid,error,verified,scanned_at)
    VALUES (@path,@dir,@name,@size,@mtime,@page_count,@has_metadata,@ci_series,@ci_number,@ci_volume,@ci_title,@series_id,@issue_id,@valid,@error,@verified,datetime('now'))
    ON CONFLICT(path) DO UPDATE SET dir=excluded.dir,name=excluded.name,size=excluded.size,mtime=excluded.mtime,
      page_count=excluded.page_count,has_metadata=excluded.has_metadata,ci_series=excluded.ci_series,ci_number=excluded.ci_number,
      ci_volume=excluded.ci_volume,ci_title=excluded.ci_title,valid=excluded.valid,error=excluded.error,verified=excluded.verified,scanned_at=excluded.scanned_at`)
    .run({ page_count: null, has_metadata: 0, ci_series: null, ci_number: null, ci_volume: null, ci_title: null, series_id: null, issue_id: null, valid: 1, error: null, verified: 0, ...r });
}
export function linkLibraryFile(db, path, seriesId, issueId) {
  db.prepare('UPDATE library_files SET series_id=?, issue_id=? WHERE path=?').run(seriesId ?? null, issueId ?? null, path);
}
export function getLibraryFile(db, path) { return db.prepare('SELECT * FROM library_files WHERE path=?').get(path); }
export function deleteLibraryFile(db, path) { return db.prepare('DELETE FROM library_files WHERE path=?').run(path).changes; }
export function listLibraryFiles(db, { filter = 'all', limit = 2000 } = {}) {
  const where = filter === 'untagged' ? 'WHERE valid=1 AND has_metadata=0'
    : filter === 'corrupt' ? 'WHERE valid=0'
    : filter === 'cbr' ? "WHERE name LIKE '%.cbr'" : '';
  return db.prepare(`SELECT * FROM library_files ${where} ORDER BY dir, name LIMIT ?`).all(Math.max(1, Math.min(5000, limit)));
}
export function libraryStats(db) {
  const r = db.prepare(`SELECT COUNT(*) total, COALESCE(SUM(size),0) bytes,
    SUM(CASE WHEN valid=1 AND has_metadata=1 THEN 1 ELSE 0 END) tagged,
    SUM(CASE WHEN valid=1 AND has_metadata=0 THEN 1 ELSE 0 END) untagged,
    SUM(CASE WHEN valid=0 THEN 1 ELSE 0 END) corrupt,
    SUM(CASE WHEN name LIKE '%.cbr' THEN 1 ELSE 0 END) cbr FROM library_files`).get();
  return { total: r.total, bytes: r.bytes, tagged: r.tagged || 0, untagged: r.untagged || 0, corrupt: r.corrupt || 0, cbr: r.cbr || 0 };
}
// `only` (optional RegExp): prune ONLY rows whose path matches — a scan must
// never delete index rows for file types it doesn't walk (e.g. plugin-indexed
// ebook files during a comic scan, whose walker only sees .cbz/.cbr).
// `since` (librarySnapshot, taken before the folder was listed): a file indexed
// later, a download that landed meanwhile, is missing from the list, not from disk.
export const librarySnapshot = (db) => db.prepare("SELECT datetime('now') t").get().t;
export function pruneLibraryFiles(db, seen, only = null, since = null) {
  const keep = seen instanceof Set ? seen : new Set(seen);
  const gone = [];
  for (const row of db.prepare('SELECT path, scanned_at FROM library_files').all()) {
    if (only && !only.test(row.path)) continue;
    if (keep.has(row.path) || (since && row.scanned_at >= since && existsSync(row.path))) continue;
    gone.push(row.path);
  }
  // One transaction, not one commit per deleted row.
  const del = db.prepare('DELETE FROM library_files WHERE path=?');
  db.transaction(() => { for (const p of gone) del.run(p); })();
  return gone.length;
}

// --- Collection (radar) ---
// A collection series = one you monitor (followed) OR own a valid linked file for.
// Last path segment (folder name) of a dir, across / or \ separators.
function dirBaseName(d) { return d ? (String(d).split(/[\\/]/).filter(Boolean).pop() || null) : null; }

// The mapped collection set BEFORE any filter chip is applied — shared by the
// list query, the combined page query, and the per-filter counts so all three
// see byte-identical rows and can never disagree. One SQL, one JS map.
//
// Scale note (~100k+ file-less "on-demand" ebook rows): the per-series file and
// issue rollups are pre-aggregated ONCE in two grouped CTEs (lfroll/issroll) and
// LEFT JOINed, instead of running a handful of correlated subqueries per row.
// What stays correlated is gated so it only runs where it can be non-trivial:
// the cv_issues scans only for CV-matched series, the corrupt/folder scans only
// for a series that actually has files. A file-less row therefore triggers no
// correlated table probe beyond its personal-follow check.
// Self-described type whitelist as bound params — every collection query's WHERE
// gate and CASE guards reference it. Empty set → the guard is the constant 0.
// `alias` picks whether the guard reads the series alias (s.type, inside the base
// query) or the plain column (type, when filtering the wrapped `coll` CTE).
function selfTypeGuard(alias = 's.') {
  const selfTypes = [...SELF_DESCRIBED_TYPES];
  const params = {};
  selfTypes.forEach((t, i) => { params['st' + i] = t; });
  const col = `${alias}type`;
  const guard = selfTypes.length ? `${col} IN (${selfTypes.map((_, i) => '@st' + i).join(',')})` : '0';
  return { selfTypes, params, guard };
}

// The per-series rollups, pre-aggregated ONCE (a single grouped pass over the
// small library_files/issues tables) instead of a fistful of correlated
// subqueries per row. At ~150k file-less on-demand ebook rows the correlated
// form re-probed those tables ~8× per row; the CTE join collapses that to two
// scans plus a couple of genuinely per-row lookups (gated so they only run where
// they can be non-trivial). Shared verbatim by every collection query so they can
// never see different rollups. Requires @uid.
// `scopeSql` optionally narrows the two GROUP BY rollups to a subset of series
// (a `SELECT id …` subquery for one library, or a bound id list for a page).
// SQLite won't push an outer `WHERE s.id IN (…)` / `s.library_id=@lib` down
// through a GROUP BY, so at 150k+ series a page load would otherwise re-aggregate
// the ENTIRE catalog just to read a few hundred rows — push the filter in here.
// Empty scope = whole catalog (unchanged behaviour). Requires @uid.
const collCtes = (scopeSql = '') => {
  const w = scopeSql ? `WHERE series_id IN (${scopeSql})` : '';
  return `
  lfroll AS (
    SELECT series_id,
      SUM(CASE WHEN valid=1 THEN 1 ELSE 0 END) file_count,
      SUM(CASE WHEN valid=0 THEN 1 ELSE 0 END) invalid_count,
      COALESCE(SUM(CASE WHEN valid=1 THEN size ELSE 0 END), 0) size_bytes,
      SUM(CASE WHEN valid=1 AND has_metadata=0 THEN 1 ELSE 0 END) untagged,
      COUNT(DISTINCT CASE WHEN valid=1 AND issue_id IS NOT NULL THEN issue_id END) owned_issues,
      COUNT(DISTINCT CASE WHEN valid=1 AND cv_issue_id IS NOT NULL THEN cv_issue_id END) cv_owned
    FROM library_files ${w} GROUP BY series_id
  ),
  issroll AS (
    SELECT series_id,
      COUNT(*) bc_total,
      SUM(CASE WHEN status IN ('queued','downloading','grabbed','tagging') THEN 1 ELSE 0 END) active
    FROM issues ${w} GROUP BY series_id
  ),
  -- The active user's personal follows, materialised once (tiny) — joined in
  -- rather than an EXISTS re-probed on every one of ~150k rows.
  myfollow AS (SELECT series_id FROM user_follows WHERE user_id=@uid)`;
};

// Scope a rollup to one library's series (used by the paged/count/legacy paths
// when a single library is being viewed) — null library = whole catalog.
const libraryScopeSql = (library) => (library != null ? 'SELECT id FROM series WHERE library_id=@lib' : '');

// The four LEFT JOINs every collection query shares.
const COLL_JOINS = `
  FROM series s
  LEFT JOIN cv_series cv ON cv.comicvine_id=s.cv_id
  LEFT JOIN lfroll lf ON lf.series_id=s.id
  LEFT JOIN issroll iss ON iss.series_id=s.id
  LEFT JOIN myfollow mf ON mf.series_id=s.id`;

// Full display column list (drives the row shape) — expensive per-row lookups
// (file_dir, cv_latest) live here, so this select is only ever run for a bounded
// set of ids (a page), never the whole 150k membership set.
function collFullCols(guard) {
  return `SELECT s.id, s.title, s.publisher, s.year, s.cover_url, s.followed, s.monitor, s.monitor_from, s.cv_id, s.cv_locked, s.url, s.restricted, s.type, cv.metron_status pub_status,
      (mf.series_id IS NOT NULL) my_follow,
      cv.name cv_name, cv.publisher cv_publisher, cv.start_year cv_year, cv.image_url cv_image,
      CASE WHEN ${guard} THEN COALESCE(iss.bc_total, 0) ELSE 0 END bc_total,
      CASE WHEN ${guard} THEN COALESCE(lf.owned_issues, 0) ELSE 0 END bc_owned,
      CASE WHEN s.cv_id IS NULL THEN 0 ELSE (SELECT COUNT(*) FROM cv_issues ci WHERE ci.cv_series_id=s.cv_id) END cv_total,
      COALESCE(lf.cv_owned, 0) cv_owned,
      CASE WHEN ${guard} THEN 0 ELSE COALESCE(lf.untagged, 0) END untagged,
      CASE WHEN COALESCE(lf.invalid_count, 0) = 0 THEN 0 ELSE
        (SELECT COUNT(*) FROM library_files bad WHERE bad.series_id=s.id AND bad.valid=0
          AND NOT EXISTS (SELECT 1 FROM library_files g WHERE g.series_id=s.id AND g.valid=1
            AND g.cv_issue_id IS NOT NULL AND g.cv_issue_id=bad.cv_issue_id)) END corrupt,
      COALESCE(lf.file_count, 0) file_count,
      CASE WHEN COALESCE(lf.file_count, 0) = 0 THEN NULL ELSE
        (SELECT g.dir FROM library_files g WHERE g.series_id=s.id AND g.valid=1 GROUP BY g.dir ORDER BY COUNT(*) DESC LIMIT 1) END file_dir,
      CASE WHEN s.cv_id IS NULL THEN NULL ELSE (SELECT MAX(ci.cover_date) FROM cv_issues ci WHERE ci.cv_series_id=s.cv_id) END cv_latest,
      CASE WHEN ${guard} THEN 0 ELSE COALESCE(iss.active, 0) END active,
      COALESCE(lf.size_bytes, 0) size_bytes`;
}

// Lean column list — ONLY what the filter predicates and sorts need. Cheap enough
// to compute across the whole membership set (the two correlated bits, cv_total
// and corrupt, are gated to the handful of series that can be non-trivial), so it
// drives id-selection (for a page) and the fused chip counts.
function collLeanCols(guard) {
  return `SELECT s.id, s.title, s.type, s.cv_id, s.followed, s.monitor, s.year, cv.metron_status pub_status,
      (mf.series_id IS NOT NULL) my_follow,
      CASE WHEN ${guard} THEN 0 ELSE COALESCE(lf.untagged, 0) END untagged,
      CASE WHEN COALESCE(lf.invalid_count, 0) = 0 THEN 0 ELSE
        (SELECT COUNT(*) FROM library_files bad WHERE bad.series_id=s.id AND bad.valid=0
          AND NOT EXISTS (SELECT 1 FROM library_files g WHERE g.series_id=s.id AND g.valid=1
            AND g.cv_issue_id IS NOT NULL AND g.cv_issue_id=bad.cv_issue_id)) END corrupt,
      CASE WHEN s.cv_id IS NULL THEN 0 ELSE (SELECT COUNT(*) FROM cv_issues ci WHERE ci.cv_series_id=s.cv_id) END cv_total,
      COALESCE(lf.cv_owned, 0) cv_owned,
      COALESCE(lf.file_count, 0) file_count`;
}

// Plugins that can find series by something core has no column for (an ISBN):
// each is `match(search) -> series ids`. See registerSearchMatcher.
export const SEARCH_MATCHERS = [];

// The Library search condition, shared by every collection query so the rows,
// the counts and the A-Z offsets always agree. It is one set of series ids:
// what the search index finds (src/searchIndex.js), what plugins match, and
// the series changed so recently that they are not indexed yet, read from their
// own rows. Of those, only self-described ones (books, audiobooks) have an
// author in the publisher column; a comic's holds its download source's
// publisher, which the grid never shows. `rank` orders best match first.
function searchSql(search) {
  if (!search) return { sql: '', params: {}, rank: null };
  const ids = new Set();
  for (const m of SEARCH_MATCHERS) {
    try { for (const id of m.match(String(search)) || []) ids.add(id); } catch { /* one plugin failing must not break search */ }
  }
  const index = searchIndexSql(search);
  const { guard } = selfTypeGuard('p.');
  const like = (col) => `${col} LIKE @q ESCAPE '!'`; // a typed % is a percent sign
  const own = `SELECT p.id FROM series p LEFT JOIN cv_series pcv ON pcv.comicvine_id = p.cv_id
    WHERE (${like('p.title')} OR ${like('pcv.name')} OR ${like('pcv.publisher')} OR (${guard} AND ${like('p.publisher')}))`;
  // A series the index has not caught up with is read from its own rows, each
  // word on its own like the index does, books inside it included.
  const words = index ? String(search).split(/\s+/).filter(Boolean).slice(0, 12) : [];
  const wordParams = Object.fromEntries(words.map((w, i) => [`w${i}`, `%${w.replace(/[%_!]/g, '!$&')}%`]));
  const late = `SELECT p.id FROM series p LEFT JOIN cv_series pcv ON pcv.comicvine_id = p.cv_id
    WHERE p.id IN (${PENDING_SQL}) ${words.map((_, i) => {
    const has = (col) => `${col} LIKE @w${i} ESCAPE '!'`;
    return `AND (${has('p.title')} OR ${has('pcv.name')} OR ${has('pcv.publisher')} OR (${guard} AND (${has('p.publisher')}
      OR EXISTS (SELECT 1 FROM issues pi WHERE pi.series_id = p.id AND ${has('pi.title')}))))`;
  }).join(' ')}`;
  return {
    sql: `AND s.id IN (${[
      // Nothing but punctuation typed: the index holds none, so read every row.
      index ? index.ids : own,
      ...(index ? [late] : []),
      ...(ids.size ? ['SELECT value FROM json_each(@searchIds)'] : []),
    ].join(' UNION ALL ')})`,
    params: { ...index?.params, ...(index ? wordParams : { q: `%${String(search).replace(/[%_!]/g, '!$&')}%` }), ...(ids.size ? { searchIds: JSON.stringify([...ids]) } : {}) },
    rank: index?.rank || null,
  };
}

// A collection MEMBER = followed OR owns a valid file OR the caller personally
// follows OR (self-described) has catalog issue rows. The optional scope narrows
// by mature-visibility / library / search. Returns the WHERE fragment + its params.
function membershipWhere({ guard, selfTypesLen, includeRestricted = true, library = null, search = '', restrictIds = null, excludeIds = null, collectionsOnly = false, excludeSelfDescribed = false }) {
  const find = searchSql(search);
  const sql = `WHERE (s.followed=1 OR COALESCE(lf.file_count, 0) > 0
           OR mf.series_id IS NOT NULL
           ${selfTypesLen ? `OR (${guard} AND COALESCE(iss.bc_total, 0) > 0)` : ''})
      ${excludeSelfDescribed && selfTypesLen ? `AND NOT (${guard})` : ''}
      ${includeRestricted ? '' : 'AND s.restricted = 0'}
      ${library != null ? 'AND s.library_id = @lib' : ''}
      ${restrictIds ? 'AND s.id IN (SELECT value FROM json_each(@restrictIds))' : ''}
      ${excludeIds ? 'AND s.id NOT IN (SELECT value FROM json_each(@excludeIds))' : ''}
      ${collectionsOnly && selfTypesLen ? `AND ${guard} AND COALESCE(iss.bc_total, 0) >= 2` : ''}
      ${find.sql}`;
  const params = {
    ...(library != null ? { lib: library } : {}),
    ...(restrictIds ? { restrictIds: JSON.stringify(restrictIds) } : {}),
    ...(excludeIds ? { excludeIds: JSON.stringify(excludeIds) } : {}),
    ...find.params,
  };
  return { sql, params, find };
}

// Sort clauses over OUTPUT columns (id/title/cv_total/cv_owned) — valid whether
// applied to the flat base query or the wrapped `coll` CTE. `title` == s.title
// (the catalog title), matching the historical ORDER BY s.title exactly.
const COLL_ORDERS = {
  title: 'ORDER BY title',
  added: 'ORDER BY id DESC',
  // +title: the tie-break must not steer the planner onto idx_series_title.
  // Without planner statistics it walked all of `series` through that index
  // (a random lookup per row) for an order the index can't give anyway: 4x
  // slower than a plain scan on a 320k-row catalog. Same order (no collation).
  missing: 'ORDER BY (cv_total - cv_owned) DESC, +title',
  // Publication year, newest first — books/audiobooks carry it; nulls sort last.
  year: 'ORDER BY CAST(year AS INTEGER) DESC, title',
  'year-asc': 'ORDER BY (year IS NULL), CAST(year AS INTEGER) ASC, title',
};

// The ORDER BY for a sort. 'relevance' only means something for a search the
// index can rank; without one it is the title order.
const collOrder = (sort, find) => (sort === 'relevance' && find?.rank
  ? `ORDER BY COALESCE(${find.rank('id')}, 5), title`
  : COLL_ORDERS[sort] || COLL_ORDERS.title);

// SQL translation of every seriesMatchesFilter chip, evaluated over the wrapped
// `coll` CTE's columns (id,title,type,cv_id,followed,my_follow,untagged,corrupt,
// cv_total,cv_owned). Each branch mirrors the JS in seriesMatchesFilter EXACTLY;
// keep the two in lockstep. Mutates `params` with any type-lane literals it binds.
function chipPredicateSql(filter, { guardOuter, seriesTypeList, params }) {
  // Mapped `type` == COALESCE(NULLIF(type,''),'comic'): the ||'comic' default the
  // mapper applies to comics, and a no-op for self-described (always non-empty).
  const effType = `COALESCE(NULLIF(type,''),'comic')`;
  if (filter === 'incomplete') return 'cv_id IS NOT NULL AND cv_total > cv_owned';   // missing>0 (only CV series)
  if (filter === 'followed') return 'my_follow = 1';                                 // per-user star
  if (filter === 'monitored') return 'COALESCE(followed,0) = 1';                     // monitor != none (followed is kept in sync)
  if (filter === 'unmonitored') return 'COALESCE(followed,0) = 0';                   // !monitored
  if (filter === 'ongoing') return "pub_status = 'Ongoing'";                        // publication status (enriched metadata)
  if (filter === 'ended') return "pub_status IN ('Completed','Cancelled')";
  if (filter === 'problems') return 'untagged > 0 OR corrupt > 0';
  // Nothing on disk at all. A mass-add whose downloads failed leaves exactly
  // this: followed series with no file to their name. (Membership keeps them
  // in the collection precisely because they are followed.)
  if (filter === 'empty') return 'COALESCE(file_count, 0) = 0';
  if (filter === 'unmatched') return `cv_id IS NULL AND COALESCE(${guardOuter},0) = 0`; // !matched
  if (filter === 'comics') return `${effType} NOT IN (${seriesTypeList}) OR ${effType} = 'comic'`;
  if (SERIES_TYPES.includes(filter)) { const p = laneParam(filter); params[p] = filter; return `${effType} = @${p}`; }
  return '1'; // all / unknown → everything
}

// Build the one-pass chip-count SQL (+ bound params) over the membership set.
// Exported separately from execution so the server can run it on a worker
// thread: better-sqlite3 is synchronous, and this is the app's heaviest read —
// at 320k series it blocks the event loop for ~0.5-1s, stalling every other
// request (pages, covers) behind it.
export function buildCollCountSql({ keys = [], filter = 'all', search = '', includeRestricted = true, userId = null, library = null, restrictIds = null, excludeIds = null, collectionsOnly = false, excludeSelfDescribed = false, jumpLetter = null, buckets = false } = {}) {
  const { selfTypes, params: selfParams, guard } = selfTypeGuard('s.');
  const { guard: guardOuter } = selfTypeGuard('');
  const seriesTypes = [...SERIES_TYPES];
  const stParams = {}; seriesTypes.forEach((t, i) => { stParams['ktype' + i] = t; });
  const seriesTypeList = seriesTypes.length ? seriesTypes.map((_, i) => '@ktype' + i).join(',') : `''`;
  const mem = membershipWhere({ guard, selfTypesLen: selfTypes.length, includeRestricted, library, search, restrictIds, excludeIds, collectionsOnly, excludeSelfDescribed });
  const params = { uid: userId ?? -1, ...selfParams, ...stParams, ...mem.params };
  const predCtx = { guardOuter, seriesTypeList, params };
  // A-Z jump: `__total` becomes the count of matching members that sort before
  // this letter — i.e. the row offset of the first title in its bucket, under
  // the title sort's binary `ORDER BY title` (so `title < @jumpLetter` is exact).
  // The caller only reads `__total`, so the chip selects are skipped.
  const jump = jumpLetter ? ' AND title < @jumpLetter' : '';
  if (jumpLetter) params.jumpLetter = jumpLetter;
  // Buckets mode: one row of 26 offsets, A..Z, each the count of matching
  // members sorting before that letter (same binary ORDER BY title as the jump).
  // The A-Z rail fetches these once per scope so a click needs no round trip.
  if (buckets) {
    const gate = filter && filter !== 'all' ? `(${chipPredicateSql(filter, predCtx)}) AND ` : '';
    const sels = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
      .map((L) => `SUM(CASE WHEN ${gate}title < '${L}' THEN 1 ELSE 0 END) "${L}"`);
    const sql = `WITH ${collCtes(libraryScopeSql(library))},
      coll AS (${collLeanCols(guard)} ${COLL_JOINS} ${mem.sql})
      SELECT ${sels.join(', ')} FROM coll`;
    return { sql, params };
  }
  const selects = keys.map((k) => k === 'all'
    ? `COUNT(*) "all"`
    : `SUM(CASE WHEN (${chipPredicateSql(k, predCtx)}) THEN 1 ELSE 0 END) "${k}"`);
  const totalSel = filter && filter !== 'all'
    ? `SUM(CASE WHEN (${chipPredicateSql(filter, predCtx)})${jump} THEN 1 ELSE 0 END) "__total"`
    : (jumpLetter ? `SUM(CASE WHEN 1${jump} THEN 1 ELSE 0 END) "__total"` : `COUNT(*) "__total"`);
  selects.push(totalSel);
  const sql = `WITH ${collCtes(libraryScopeSql(library))},
    coll AS (${collLeanCols(guard)} ${COLL_JOINS} ${mem.sql})
    SELECT ${selects.join(', ')} FROM coll`;
  return { sql, params };
}

/** Shape a count row (from either thread) into { counts, total }. */
export function collCountRowToResult(keys, row) {
  const counts = {};
  for (const k of keys) counts[k] = (row && row[k]) || 0;
  return { counts, total: (row && row.__total) || 0 };
}

// One lean SQL pass over the membership set → { counts, total }. counts are
// filter-INDEPENDENT (each chip tallied over the search set), total honors the
// active filter. Replaces mapping 150k rows just to count them.
function collCountPass(db, opts = {}) {
  if (opts.search) updateSearchIndex(db);
  const { sql, params } = buildCollCountSql(opts);
  return collCountRowToResult(opts.keys || [], db.prepare(sql).get(params) || {});
}

// Row offset of the first series in a letter's bucket, within the current
// filter/search/library scope — so the A-Z rail can scroll straight to it. The
// letter is an uppercase A-Z; the '#' bucket (digits/symbols) is offset 0, which
// the caller handles without asking. Matches the title sort's binary ordering.
export function collectionJumpOffset(db, { letter, ...opts } = {}) {
  if (!letter) return 0;
  const { sql, params } = collectionJumpQuery({ letter, ...opts });
  return jumpOffsetFromRow(db.prepare(sql).get(params));
}
// The SQL behind collectionJumpOffset / collectionBuckets, and their row
// mappers, so the server can run them on the count worker.
export function collectionJumpQuery({ letter, ...opts } = {}) {
  return buildCollCountSql({ ...opts, keys: [], jumpLetter: String(letter).toUpperCase().slice(0, 1) });
}
export const jumpOffsetFromRow = (row) => Number(row?.__total) || 0;

// Every letter's row offset in one query, for the A-Z rail: { '#': 0, A, B, …Z }.
// '#' (digits/symbols) is always the first bucket at 0.
export function collectionBuckets(db, opts = {}) {
  if (opts.search) updateSearchIndex(db);
  const { sql, params } = collectionBucketsQuery(opts);
  return bucketsFromRow(db.prepare(sql).get(params));
}
export function collectionBucketsQuery(opts = {}) {
  return buildCollCountSql({ ...opts, keys: [], buckets: true });
}
export function bucketsFromRow(row) {
  const out = { '#': 0 };
  for (const L of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') out[L] = Number(row?.[L]) || 0;
  return out;
}

// Hydrate the full row shape for a bounded, ordered list of series ids — the
// expensive display columns run for a PAGE (≤limit), never the whole set. Rows
// come back in the given id order.
function mapCollectionByIds(db, ids, { userId = null } = {}) {
  if (!ids.length) return [];
  const { params: selfParams, guard } = selfTypeGuard('s.');
  const idParams = {}; ids.forEach((v, i) => { idParams['id' + i] = v; });
  const ph = ids.map((_, i) => '@id' + i).join(',');
  const rows = db.prepare(`WITH ${collCtes(ph)}
    ${collFullCols(guard)} ${COLL_JOINS}
    WHERE s.id IN (${ph})`).all({ uid: userId ?? -1, ...selfParams, ...idParams });
  const byId = new Map(rows.map((r) => [r.id, mapCollectionRow(r)]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

// ComicVine is the data source. A matched comic shows CV name/publisher/year/
// cover and rolls up against CV's issues. An unmatched comic surfaces NO source
// metadata — just a neutral "needs a ComicVine match" state (sources are
// download-only). Self-described rows render from their own columns. The SINGLE
// row→object mapper, shared by the full-array and paged paths so no shape drifts.
function mapCollectionRow(r) {
  const sourced = !String(r.url).startsWith('cv:');
  if (!r.cv_id) {
    if (SELF_DESCRIBED_TYPES.has(r.type)) {
      // Every issue is either OWNED (a valid local file) or AVAILABLE (an
      // on-demand entry that downloads on first open) — never "missing".
      const owned = r.bc_owned;
      const available = Math.max(0, r.bc_total - owned);
      return {
        id: r.id, followed: r.my_follow ? 1 : 0, monitored: r.followed, monitor: r.monitor || (r.followed ? 'all' : 'none'), monitor_from: r.monitor_from ?? null, pub_status: r.pub_status || null, cv_id: null, cv_locked: 0, sourced: false, matched: true, source: 'local',
        title: r.title, publisher: r.publisher, year: r.year, cover_url: r.cover_url, restricted: !!r.restricted, type: r.type,
        folder: dirBaseName(r.file_dir), files: r.file_count,
        total: r.bc_total, owned, missing: 0, available, on_demand: available > 0, untagged: 0, corrupt: r.corrupt,
        latest: null, active: 0, size: r.size_bytes,
      };
    }
    return {
      id: r.id, followed: r.my_follow ? 1 : 0, monitored: r.followed, monitor: r.monitor || (r.followed ? 'all' : 'none'), monitor_from: r.monitor_from ?? null, pub_status: r.pub_status || null, cv_id: null, cv_locked: 0, sourced, matched: false, source: 'unmatched',
      title: null, publisher: null, year: null, cover_url: null, restricted: !!r.restricted, type: r.type || 'comic',
      folder: dirBaseName(r.file_dir), files: r.file_count,
      total: 0, owned: 0, missing: 0, available: 0, on_demand: false, untagged: r.untagged, corrupt: r.corrupt,
      latest: null, active: r.active, size: r.size_bytes,
    };
  }
  const total = r.cv_total;
  const owned = Math.min(r.cv_owned, r.cv_total);
  return {
    id: r.id, followed: r.my_follow ? 1 : 0, monitored: r.followed, monitor: r.monitor || (r.followed ? 'all' : 'none'), monitor_from: r.monitor_from ?? null, pub_status: r.pub_status || null, cv_id: r.cv_id, cv_locked: r.cv_locked, sourced, matched: true, source: 'cv',
    title: r.cv_name || r.title, publisher: r.cv_publisher || null, year: r.cv_year || null, cover_url: r.cv_image || null,
    cv_name: r.cv_name, cv_year: r.cv_year, restricted: !!r.restricted, type: r.type || 'comic',
    // The other two branches carry this; without it a matched series looked
    // like it had no files at all to anything reading the mapped row.
    folder: dirBaseName(r.file_dir), files: r.file_count,
    total, owned, missing: Math.max(0, total - owned), available: 0, on_demand: false, untagged: r.untagged, corrupt: r.corrupt,
    latest: r.cv_latest, active: r.active, size: r.size_bytes,
  };
}

// The full mapped collection set BEFORE any filter chip — the flat base query
// over the whole membership set. Used by the array API (stats/tests/internal
// callers) and the legacy full-array route. Not paginated: every member is
// mapped, so prefer collectionPage with a limit for the Library grid.
function mapCollection(db, { search = '', sort = 'title', includeRestricted = true, userId = null, library = null, excludeSelfDescribed = false } = {}) {
  const { selfTypes, params: selfParams, guard } = selfTypeGuard('s.');
  if (search) updateSearchIndex(db);
  const mem = membershipWhere({ guard, selfTypesLen: selfTypes.length, includeRestricted, library, search, excludeSelfDescribed });
  const orderBy = collOrder(sort, mem.find);
  // Scope the per-series rollups (files, issues) the same way as the member
  // set: without it they aggregate every issue in the catalog, on-demand
  // ebook and audiobook entries included, for a result that keeps none of them.
  const excl = excludeSelfDescribed && selfTypes.length;
  const scopeSql = excl
    ? `SELECT id FROM series WHERE ${library != null ? 'library_id=@lib AND ' : ''}NOT (${selfTypeGuard('').guard})`
    : libraryScopeSql(library);
  // Wrap the base select in a `coll` CTE so the ORDER BY resolves cv_total /
  // cv_owned / title against REAL (materialised) columns. Referencing output
  // aliases inside an ORDER BY expression like (cv_total - cv_owned) is not
  // reliably resolved by SQLite — the missing sort silently mis-ordered.
  const rows = db.prepare(`WITH ${collCtes(scopeSql)},
    coll AS (${collFullCols(guard)} ${COLL_JOINS} ${mem.sql})
    SELECT * FROM coll ${orderBy}`).all({ uid: userId ?? -1, ...selfParams, ...mem.params });
  return rows.map(mapCollectionRow);
}

export function collectionSeries(db, { filter = 'all', excludeSelfDescribed = false, ...opts } = {}) {
  // Mobile clients consume the unpaginated array shape and can't yet handle the
  // on-demand ebook/audiobook catalogs (hundreds of thousands of self-described
  // entries), so callers can ask to drop plugin-owned self-described library
  // types and keep the native comics. That set is small, so it is selected by
  // id first (an indexed walk over the native types) and only those rows are
  // hydrated, with the file/issue rollups scoped to them. Mapping the whole
  // catalog and discarding most of it afterwards cost ~4 s per request on a
  // large library, for a few thousand comics in the answer.
  if (excludeSelfDescribed && SELF_DESCRIBED_TYPES.size) return nativeCollectionSeries(db, { filter, ...opts });
  return mapCollection(db, opts).filter((r) => seriesMatchesFilter(r, filter));
}

// The native (non-self-described) members of the collection, same row shape
// and membership rule as mapCollection. Ids come off idx_series_type (native
// types are a handful of values; NULL/'' mean comic), membership is checked
// with indexed EXISTS probes, then the ids are hydrated in one query whose
// rollups aggregate only those series.
function nativeCollectionSeries(db, { filter = 'all', search = '', sort = 'title', includeRestricted = true, userId = null, library = null } = {}) {
  const { params: selfParams, guard } = selfTypeGuard('s.');
  const native = SERIES_TYPES.filter((t) => !SELF_DESCRIBED_TYPES.has(t));
  const ntParams = {}; native.forEach((t, i) => { ntParams['nt' + i] = t; });
  const nativeList = native.length ? native.map((_, i) => '@nt' + i).join(',') : `'comic'`;
  if (search) updateSearchIndex(db);
  const find = searchSql(search);
  const idRows = db.prepare(`SELECT s.id FROM series s
    WHERE (s.type IS NULL OR s.type = '' OR s.type IN (${nativeList})) AND NOT (${guard})
      AND (s.followed = 1
           OR EXISTS (SELECT 1 FROM library_files f WHERE f.series_id = s.id AND f.valid = 1)
           OR EXISTS (SELECT 1 FROM user_follows uf WHERE uf.series_id = s.id AND uf.user_id = @uid))
      ${includeRestricted ? '' : 'AND s.restricted = 0'}
      ${library != null ? 'AND s.library_id = @lib' : ''}
      ${find.sql}`)
    .all({ uid: userId ?? -1, ...selfParams, ...ntParams, ...(library != null ? { lib: library } : {}), ...find.params });
  if (!idRows.length) return [];
  const ids = JSON.stringify(idRows.map((r) => r.id));
  const scope = 'SELECT value FROM json_each(@ids)';
  const orderBy = collOrder(sort, find);
  const rows = db.prepare(`WITH ${collCtes(scope)},
    coll AS (${collFullCols(guard)} ${COLL_JOINS} WHERE s.id IN (${scope}))
    SELECT * FROM coll ${orderBy}`).all({ uid: userId ?? -1, ...selfParams, ...find.params, ids });
  return rows.map(mapCollectionRow).filter((r) => seriesMatchesFilter(r, filter));
}

// A Library page: rows for one filter/search/sort window (LIMIT/OFFSET), the
// total for that filter, and the filter-independent chip counts — all in SQL, so
// a page stays a few hundred KB no matter how large the collection.
//
// Backward-compat: WITHOUT `limit`, returns the legacy fused shape (ALL rows +
// counts, mapped once in JS) that the pre-pagination fused route relied on. WITH
// `limit`, paginates in SQL: filter+sort+search are pushed into the query, the
// page is selected by id then hydrated (expensive columns only for the page),
// and chip counts come from one lean COUNT pass — never by mapping every row.
export function collectionPage(db, { keys = [], filter = 'all', limit = null, offset = 0, ...opts } = {}) {
  if (limit == null) {
    // Legacy fused path: map the whole set once, tally chips + rows in JS.
    const all = mapCollection(db, opts);
    const counts = {};
    for (const k of keys) counts[k] = k === 'all' ? all.length : all.filter((r) => seriesMatchesFilter(r, k)).length;
    const rows = filter && filter !== 'all' ? all.filter((r) => seriesMatchesFilter(r, filter)) : all;
    return { rows, counts, total: rows.length };
  }
  const { search = '', sort = 'title', includeRestricted = true, userId = null, library = null, restrictIds = null, excludeIds = null, collectionsOnly = false, excludeSelfDescribed = false } = opts;
  const cap = Math.max(1, Math.min(500, Number(limit) || 200));
  const off = Math.max(0, Number(offset) || 0);
  // Chip counts + this filter's total, one lean pass — but ONLY when chips are
  // asked for (page 1). loadMore passes keys=[] so a scroll page skips this whole
  // scan (the total/counts don't change between pages of the same filter, and the
  // client already holds them). total is null then; the client keeps page 1's.
  const { counts, total } = keys.length
    ? collCountPass(db, { keys, filter, search, includeRestricted, userId, library, restrictIds, excludeIds, collectionsOnly, excludeSelfDescribed })
    : { counts: {}, total: null };
  if (search && !keys.length) updateSearchIndex(db);
  // Select the page's ids in sort order (lean scan), then hydrate the full shape.
  const { selfTypes, params: selfParams, guard } = selfTypeGuard('s.');
  const { guard: guardOuter } = selfTypeGuard('');
  const seriesTypes = [...SERIES_TYPES];
  const stParams = {}; seriesTypes.forEach((t, i) => { stParams['ktype' + i] = t; });
  const seriesTypeList = seriesTypes.length ? seriesTypes.map((_, i) => '@ktype' + i).join(',') : `''`;
  const mem = membershipWhere({ guard, selfTypesLen: selfTypes.length, includeRestricted, library, search, restrictIds, excludeIds, collectionsOnly, excludeSelfDescribed });
  const idParams = { uid: userId ?? -1, ...selfParams, ...stParams, ...mem.params, lim: cap, off };
  const pred = chipPredicateSql(filter, { guardOuter, seriesTypeList, params: idParams });
  const orderBy = collOrder(sort, mem.find);
  // Fast path: when the chip predicate needs only `series` columns and the sort
  // doesn't need CV rollups, the page's ids come straight off `series` with
  // indexed EXISTS probes — no lfroll/issroll materialization. Semantically
  // identical (aggregate > 0 ⇔ EXISTS, my_follow ⇔ EXISTS user_follows); for
  // ORDER BY id DESC SQLite walks the PK backwards and stops at LIMIT, so
  // "recently added" pages are ~instant at 300k+ rows instead of re-aggregating
  // the whole library per request. incomplete/problems need the CV/file rollups
  // and stay on the CTE path; so do collectionsOnly (bc_total>=2) and the
  // missing sort (cv_total-cv_owned).
  const FAST_ORDERS = {
    title: 'ORDER BY s.title',
    relevance: mem.find.rank ? `ORDER BY COALESCE(${mem.find.rank('s.id')}, 5), s.title` : 'ORDER BY s.title',
    added: 'ORDER BY s.id DESC',
    year: 'ORDER BY CAST(s.year AS INTEGER) DESC, s.title',
    'year-asc': 'ORDER BY (s.year IS NULL), CAST(s.year AS INTEGER) ASC, s.title',
  };
  // chipPredicateSql over s.* — same expressions, source columns instead of the
  // coll CTE's output columns (chipPredicateSql already bound any @lane_ param).
  // null = this chip needs rollup columns → CTE path. Keep in lockstep with
  // chipPredicateSql / seriesMatchesFilter.
  const fastChipPred = (() => {
    const effType = `COALESCE(NULLIF(s.type,''),'comic')`;
    if (!filter || filter === 'all' || pred === '1') return '1';
    // IN (small set), not EXISTS-per-row: with an ORDER BY title walk the
    // planner probed user_follows for every row until LIMIT filled — ~3s on a
    // library the user follows nothing in. Driving from the follows set is ~3ms.
    if (filter === 'followed') return `s.id IN (SELECT series_id FROM user_follows WHERE user_id=@uid)`;
    if (filter === 'monitored') return 'COALESCE(s.followed,0) = 1';
    if (filter === 'unmonitored') return 'COALESCE(s.followed,0) = 0';
    if (filter === 'empty') return 's.id NOT IN (SELECT series_id FROM library_files WHERE valid=1 AND series_id IS NOT NULL)';
    const status = { ongoing: "'Ongoing'", ended: "'Completed','Cancelled'" }[filter];
    if (status) return `s.cv_id IN (SELECT comicvine_id FROM cv_series WHERE metron_status IN (${status}))`;
    if (filter === 'unmatched') return `s.cv_id IS NULL AND COALESCE(${guard},0) = 0`;
    if (filter === 'comics') return `${effType} NOT IN (${seriesTypeList}) OR ${effType} = 'comic'`;
    if (SERIES_TYPES.includes(filter)) return `${effType} = @${laneParam(filter)}`;
    return null; // incomplete / problems
  })();
  const fastPath = fastChipPred != null && FAST_ORDERS[sort];
  // Index steering: a title sort should ride idx_series_lib_title (walk in
  // order, stop at LIMIT); every other sort must NOT — the composite would
  // return title-ordered rows that then need a full re-sort, losing the id
  // walk's early exit. The unary + defeats index use on the library term for
  // those sorts (standard SQLite planner steering), keeping each at ~1ms.
  // Selective predicates (followed / collections) drive from their own small
  // set, so they also skip the title-index walk.
  const drivesFromSet = filter === 'followed' || collectionsOnly;
  const libTerm = library == null ? '' : (sort === 'title' && !drivesFromSet ? 'AND s.library_id = @lib' : 'AND +s.library_id = @lib');
  // Collections view: membership AND (self-described AND bc_total>=2) reduces
  // to just the latter (>=2 implies the self-described membership arm), so the
  // page drives from the multi-issue set (~80ms) instead of materializing the
  // rollup CTEs over the whole catalog (~1.5s, on the event loop). Mirrors the
  // CTE path's behavior of ignoring collectionsOnly when no self types exist.
  const memFast = collectionsOnly && selfTypes.length
    ? `${guard} AND s.id IN (SELECT series_id FROM issues GROUP BY series_id HAVING COUNT(*) >= 2)`
    : `(s.followed=1
          OR EXISTS(SELECT 1 FROM library_files xlf WHERE xlf.series_id=s.id AND xlf.valid=1)
          OR EXISTS(SELECT 1 FROM user_follows xuf WHERE xuf.user_id=@uid AND xuf.series_id=s.id)
          ${selfTypes.length ? `OR (${guard} AND EXISTS(SELECT 1 FROM issues xi WHERE xi.series_id=s.id))` : ''})`;
  const idRows = fastPath
    ? db.prepare(`SELECT s.id FROM series s
        WHERE ${memFast}
        ${includeRestricted ? '' : 'AND s.restricted = 0'}
        ${libTerm}
        ${restrictIds ? 'AND s.id IN (SELECT value FROM json_each(@restrictIds))' : ''}
        ${excludeIds ? 'AND s.id NOT IN (SELECT value FROM json_each(@excludeIds))' : ''}
        ${excludeSelfDescribed && selfTypes.length ? `AND NOT (${guard})` : ''}
        ${mem.find.sql}
        AND (${fastChipPred})
        ${FAST_ORDERS[sort]} LIMIT @lim OFFSET @off`).all(idParams)
    : db.prepare(`WITH ${collCtes(libraryScopeSql(library))},
        coll AS (${collLeanCols(guard)} ${COLL_JOINS} ${mem.sql})
        SELECT id FROM coll WHERE (${pred}) ${orderBy} LIMIT @lim OFFSET @off`).all(idParams);
  const rows = mapCollectionByIds(db, idRows.map((r) => r.id), { userId });
  return { rows, total, counts };
}

// Does a mapped collection row belong to a given filter chip? The JS source of
// truth mirrored by chipPredicateSql — keep the two in lockstep. Shared by the
// legacy list/count paths so they can never disagree.
export function seriesMatchesFilter(r, filter) {
  return filter === 'incomplete' ? r.missing > 0
    : filter === 'followed' ? !!r.followed
    : filter === 'monitored' ? !!r.monitored
    : filter === 'unmonitored' ? !r.monitored
    : filter === 'ongoing' ? r.pub_status === 'Ongoing'
    : filter === 'ended' ? ['Completed', 'Cancelled'].includes(r.pub_status)
    : filter === 'problems' ? (r.untagged > 0 || r.corrupt > 0)
    : filter === 'empty' ? !((r.files ?? r.file_count ?? 0) > 0)
    // Self-described rows are matched by construction — never "unmatched".
    : filter === 'unmatched' ? !r.matched
    // Library-type lanes. The comics lane means "not any other known type",
    // so unknown/legacy values count as comics and are never silently hidden.
    : filter === 'comics' ? !SERIES_TYPES.includes(r.type) || r.type === 'comic'
    // Any whitelisted type (built-in or plugin-registered) is its own lane.
    : SERIES_TYPES.includes(filter) ? r.type === filter
    : true;
}

// Per-filter counts over the current search set (filter-independent), for the
// filter-chip badges. One lean SQL pass — no full-set map. Kept as a standalone
// endpoint for compatibility; a Library load uses collectionPage's fused counts.
export function collectionCounts(db, { keys = [], ...opts } = {}) {
  return collCountPass(db, { keys, filter: 'all', ...opts }).counts;
}

export function seriesCollectionDetail(db, id, userId = null) {
  const series = getSeriesById(db, id);
  if (!series) return null;
  const files = db.prepare('SELECT * FROM library_files WHERE series_id=? ORDER BY name').all(id);
  const asFile = (f) => ({ path: f.path, name: f.name, valid: f.valid, has_metadata: f.has_metadata, error: f.error, size: f.size, page_count: f.page_count });
  // Per-issue copies omit the full path — the UI only shows name/size/health,
  // and on a 2,000-issue series the (JSON-escaped) paths dominated the payload.
  const assigned = new Set(db.prepare('SELECT o.path FROM file_issue_overrides o JOIN library_files f ON f.path = o.path WHERE f.series_id = ?').all(series.id).map((r) => r.path));
  const asIssueFile = (f) => ({ name: f.name, valid: f.valid, has_metadata: f.has_metadata, error: f.error, size: f.size, page_count: f.page_count, assigned: assigned.has(f.path) });
  // Invalid files already superseded by a valid copy of the same CV issue —
  // safe-to-remove duplicates (see removeSupersededFiles).
  const validCvIds = new Set(files.filter((f) => f.valid && f.cv_issue_id != null).map((f) => f.cv_issue_id));
  const superseded = files.filter((f) => !f.valid && f.cv_issue_id != null && validCvIds.has(f.cv_issue_id)).length;
  // Extra GOOD copies of one issue (see removeExtraCopies) — also removable.
  const copies = new Map();
  for (const f of files) if (f.valid && f.cv_issue_id != null) copies.set(f.cv_issue_id, (copies.get(f.cv_issue_id) || 0) + 1);
  const duplicates = [...copies.values()].reduce((n, c) => n + Math.max(0, c - 1), 0);
  const cvRow = series.cv_id ? getCvSeries(db, series.cv_id) : null;
  const cvIssues = cvRow ? listCvIssues(db, series.cv_id) : [];
  const sourced = !String(series.url).startsWith('cv:'); // has a real catalog download source
  // ComicVine is the display source when matched; the catalog title/publisher/cover are fallbacks.
  const seriesOut = {
    id: series.id,
    title: (cvRow && cvRow.name) || series.title,
    publisher: (cvRow && cvRow.publisher) || series.publisher,
    year: (cvRow && cvRow.start_year) || series.year,
    cover_url: (cvRow && cvRow.image_url) || series.cover_url,
    followed: userId != null
      ? (db.prepare('SELECT 1 FROM user_follows WHERE user_id=? AND series_id=?').get(userId, id) ? 1 : 0)
      : 0,
    monitored: series.followed,
    monitor: series.monitor || (series.followed ? 'all' : 'none'),
    monitor_from: series.monitor_from ?? null,
    cv_id: series.cv_id, cv_locked: series.cv_locked, sourced, path: series.path,
    restricted: !!series.restricted,
    type: series.type || 'comic',
    library_id: series.library_id ?? null,
    aliases: series.aliases || '',                 // user-added search names (editable)
    cv_aliases: parseAliases(cvRow && cvRow.aliases), // ComicVine's aliases (read-only hint)
  };
  const parseJson = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
  const cvOut = cvRow ? {
    comicvine_id: cvRow.comicvine_id, name: cvRow.name, publisher: cvRow.publisher,
    start_year: cvRow.start_year, count_of_issues: cvRow.count_of_issues,
    image_url: cvRow.image_url, site_detail_url: cvRow.site_detail_url, issue_count: cvIssues.length,
    description: cvRow.description || null,
    deck: cvRow.deck || null,
    // Metron enrichment (present only when cvEnrich has populated them).
    metron_rating: cvRow.metron_rating || null,
    metron_status: cvRow.metron_status || null,
    metron_year_end: cvRow.metron_year_end || null,
    metron_series_type: cvRow.metron_series_type || null,
    metron_imprint: cvRow.metron_imprint || null,
    metron_genres: parseJson(cvRow.metron_genres),
    user_fields: parseJson(cvRow.user_fields) || [],
  } : null;

  if (cvRow) {
    // ComicVine-authoritative: canonical issue list, each mapped back to a
    // catalog issue (by number) so downloads still have something to fetch.
    const bcByNum = new Map();
    for (const bi of db.prepare('SELECT id, issue_number, status FROM issues WHERE series_id=?').all(id)) {
      const k = normalizeNumber(bi.issue_number);
      if (k && !bcByNum.has(k)) bcByNum.set(k, bi);
    }
    const filesByCv = new Map();
    for (const f of files) {
      if (f.cv_issue_id == null) continue;
      if (!filesByCv.has(f.cv_issue_id)) filesByCv.set(f.cv_issue_id, []);
      filesByCv.get(f.cv_issue_id).push(f);
    }
    // Wanted-ness per issue (policy + picks, via the one view) and the picks
    // themselves, so a row can say WHY it is (or isn't) wanted.
    const wantedBy = new Map(db.prepare('SELECT cv_issue_id, why, reason FROM wanted_issues WHERE series_id=?').all(id).map((r) => [r.cv_issue_id, r]));
    const pickBy = new Map(db.prepare('SELECT cv_issue_id, want, reason FROM issue_picks WHERE series_id=?').all(id).map((r) => [r.cv_issue_id, r]));
    const picks = { want: 0, skip: 0 };
    for (const [cvid, p] of pickBy) { if (validCvIds.has(cvid)) continue; if (p.want) picks.want++; else picks.skip++; }
    const issues = cvIssues.map((ci) => {
      const fs = filesByCv.get(ci.comicvine_id) || [];
      const bc = bcByNum.get(normalizeNumber(ci.issue_number)); // an in-flight/queued row, if any
      const w = wantedBy.get(ci.comicvine_id), p = pickBy.get(ci.comicvine_id);
      const valid = fs.filter((f) => f.valid);
      const owned = valid.length > 0;
      const corrupt = fs.length > 0 && !owned;                 // file(s) on disk but none readable
      const untagged = owned && valid.every((f) => !f.has_metadata); // owned but no ComicInfo
      return {
        id: bc ? bc.id : null,             // download-queue row id (null until queued)
        cv_issue_id: ci.comicvine_id,      // what we queue by — sources resolve on demand
        number: ci.issue_number,
        title: ci.name || ('#' + (ci.issue_number ?? '?')),
        image_url: ci.image_url,           // cover art for the issue grid
        cover_date: ci.cover_date,         // list-view date column
        has_detail: !!ci.has_detail,       // full CV detail cached (drives the sweep-watch poll)
        owned,
        corrupt,
        untagged,
        status: bc ? bc.status : 'pending',
        downloadable: !owned,              // any un-owned issue can be grabbed; a source is found at download time
        wanted: !!w,                       // automation goes after it (policy or pick)
        why: w ? w.why : null,             // 'policy' | 'pick'
        pick: p ? (p.want ? 'want' : 'skip') : null,
        pick_reason: p ? p.reason : null,
        files: fs.map(asIssueFile),
      };
    });
    return {
      series: seriesOut, cv: cvOut, source: 'cv', sourced, issues, superseded, duplicates,
      wanted: wantedBy.size, picks,
      // Present on disk but tied to no issue — the UI shows these so a file
      // that reads as "missing" is explained rather than invisible.
      unlinkedFiles: files.filter((f) => f.cv_issue_id == null).map((f) => ({ ...asFile(f), ci_number: f.ci_number, ci_volume: f.ci_volume })),
    };
  }

  // Self-described series (plugin-registered types): the catalog rows ARE the
  // data — issues come from the local issues table, each with its linked files,
  // in the same shape the CV branch produces so the UI renders identically.
  if (SELF_DESCRIBED_TYPES.has(series.type || 'comic')) {
    const filesByIssue = new Map();
    for (const f of files) {
      if (f.issue_id == null) continue;
      if (!filesByIssue.has(f.issue_id)) filesByIssue.set(f.issue_id, []);
      filesByIssue.get(f.issue_id).push(f);
    }
    const issueRows = db.prepare(
      'SELECT * FROM issues WHERE series_id=? ORDER BY CAST(issue_number AS REAL), issue_number, id',
    ).all(id);
    const issues = issueRows.map((bi) => {
      const fs = filesByIssue.get(bi.id) || [];
      const valid = fs.filter((f) => f.valid);
      const owned = valid.length > 0;
      return {
        id: bi.id,                       // local issue id — plugins key routes on it
        cv_issue_id: null,               // no external identity, nothing to queue
        number: bi.issue_number,
        title: bi.title,
        image_url: null,                 // covers come from a plugin cover provider
        cover_date: null,
        has_detail: true,                // nothing more to fetch — no sweep polling
        owned,
        corrupt: fs.length > 0 && !owned,
        untagged: false,
        status: bi.status,
        downloadable: false,             // self-described types have no download sources
        files: fs.map(asIssueFile),
      };
    });
    return {
      series: { ...seriesOut, description: series.description || null },
      cv: null, source: 'local', sourced: false, matched: true, issues, superseded: 0, duplicates: 0,
      unlinkedFiles: files.filter((f) => f.issue_id == null).map(asFile),
    };
  }

  // Not matched to ComicVine — no issue data (sources are download-only). Present a
  // neutral state: the folder + the files on disk, and a prompt to match.
  return {
    series: {
      id: series.id, title: null, publisher: null, year: null, cover_url: null,
      followed: userId != null
        ? (db.prepare('SELECT 1 FROM user_follows WHERE user_id=? AND series_id=?').get(userId, id) ? 1 : 0)
        : 0,
      monitored: series.followed,
      monitor: series.monitor || (series.followed ? 'all' : 'none'),
      monitor_from: series.monitor_from ?? null,
      cv_id: null, cv_locked: 0, sourced, path: series.path,
      type: series.type || 'comic',
      library_id: series.library_id ?? null,
      folder: dirBaseName(files[0]?.dir),
    },
    cv: null, source: 'unmatched', sourced, matched: false,
    issues: [],
    files: files.map(asFile),
    unlinkedFiles: files.map(asFile),
  };
}

/* ---------- ComicVine identity ---------- */

/** Column names the user has hand-edited on a row (JSON in user_fields). */
function userLockedFields(row) {
  try { return new Set(JSON.parse(row?.user_fields || '[]')); } catch { return new Set(); }
}

export function upsertCvSeries(db, v) {
  // Respect the metadata editor: any hand-edited column keeps its current
  // value through refreshes/matches — the incoming payload only fills the rest.
  const prev = db.prepare('SELECT * FROM cv_series WHERE comicvine_id=?').get(v.id);
  const locked = userLockedFields(prev);
  if (locked.size) {
    v = { ...v };
    for (const f of ['name', 'publisher', 'start_year', 'count_of_issues', 'description', 'deck', 'image_url', 'site_detail_url', 'aliases']) {
      if (locked.has(f)) v[f] = prev[f];
    }
  }
  db.prepare(
    `INSERT INTO cv_series (comicvine_id, name, publisher, start_year, count_of_issues, description, deck, image_url, site_detail_url, aliases, meta_source, meta_ref, cached_at)
     VALUES (@id, @name, @publisher, @start_year, @count_of_issues, @description, @deck, @image_url, @site_detail_url, @aliases, @meta_source, @meta_ref, datetime('now'))
     ON CONFLICT(comicvine_id) DO UPDATE SET
       name=excluded.name, publisher=excluded.publisher, start_year=excluded.start_year,
       count_of_issues=excluded.count_of_issues, description=excluded.description,
       deck=COALESCE(excluded.deck, cv_series.deck),
       image_url=COALESCE(excluded.image_url, cv_series.image_url), site_detail_url=COALESCE(excluded.site_detail_url, cv_series.site_detail_url),
       aliases=COALESCE(excluded.aliases, cv_series.aliases),
       meta_source=COALESCE(cv_series.meta_source, excluded.meta_source),
       meta_ref=COALESCE(cv_series.meta_ref, excluded.meta_ref),
       cached_at=excluded.cached_at`
  ).run({
    meta_source: v.meta_source ?? null, meta_ref: v.meta_ref != null ? String(v.meta_ref) : null,
    id: v.id, name: v.name ?? null, publisher: v.publisher ?? null,
    start_year: v.start_year != null ? String(v.start_year) : null,
    count_of_issues: v.count_of_issues ?? null, description: v.description ?? null, deck: v.deck ?? null,
    image_url: v.image_url ?? null, site_detail_url: v.site_detail_url ?? null,
    aliases: v.aliases ?? null,
  });
  // Enrichment came back with the payload (key present = the endpoint
  // answered; null = checked, not on Metron). Absent key = leave whatever we
  // had — an un-enriched refresh must never erase enrichment.
  if (v.metron !== undefined) applyMetronEnrichment(db, v.id, v.metron);
  return v.id;
}

/** Metron ratings that flag a series as mature. */
const MATURE_RATINGS = new Set(['Mature', 'Explicit', 'Adult']);

/** Store a volume's Metron enrichment and auto-flag newly-mature series.
 *  The flag fires only on the NULL→mature TRANSITION of the stored rating, so
 *  a manual unflag sticks: later refreshes see mature→mature (no transition)
 *  and leave the user's decision alone. Returns the flagged series id, if any. */
export function applyMetronEnrichment(db, comicvineId, metron) {
  const prev = db.prepare('SELECT metron_rating, user_fields FROM cv_series WHERE comicvine_id=?').get(comicvineId);
  const locked = userLockedFields(prev);
  const rating = metron?.rating ?? null;
  const incoming = {
    metron_rating: rating,
    metron_status: metron?.status ?? null,
    metron_year_end: metron?.year_end != null ? String(metron.year_end) : null,
    metron_series_type: metron?.series_type ?? null,
    metron_imprint: metron?.imprint ?? null,
    metron_genres: Array.isArray(metron?.genres) && metron.genres.length ? JSON.stringify(metron.genres) : null,
    metron_sort_name: metron?.sort_name ?? null,
    metron_gcd_id: metron?.gcd_id != null ? String(metron.gcd_id) : null,
  };
  const cols = Object.keys(incoming).filter((c) => !locked.has(c));
  if (cols.length) {
    db.prepare(`UPDATE cv_series SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE comicvine_id=?`)
      .run(...cols.map((c) => incoming[c]), comicvineId);
  }
  const wasMature = MATURE_RATINGS.has(prev?.metron_rating || '');
  // A hand-edited rating owns the flag decision — endpoint data can't re-trigger.
  if (!locked.has('metron_rating') && !wasMature && MATURE_RATINGS.has(rating || '')) {
    const flagged = db.prepare(
      'UPDATE series SET restricted=1 WHERE cv_id=? AND restricted=0'
    ).run(comicvineId).changes;
    if (flagged) {
      return db.prepare('SELECT id FROM series WHERE cv_id=?').get(comicvineId)?.id ?? null;
    }
  }
  return null;
}

export function getCvSeries(db, comicvineId) {
  return db.prepare('SELECT * FROM cv_series WHERE comicvine_id=?').get(comicvineId);
}

// Insert an issue stub from the volume list. Preserves any detail already fetched.
export function upsertCvIssue(db, i) {
  // Hand-edited name/number survive stub refreshes (metadata editor locks).
  const prev = db.prepare('SELECT issue_number, name, user_fields FROM cv_issues WHERE comicvine_id=?').get(i.id);
  const locked = userLockedFields(prev);
  db.prepare(
    `INSERT INTO cv_issues (comicvine_id, cv_series_id, issue_number, name, cover_date, store_date, has_detail, meta_source, meta_ref, cached_at)
     VALUES (@id, @cv_series_id, @issue_number, @name, @cover_date, @store_date, @has_detail,
             COALESCE(@meta_source, (SELECT meta_source FROM cv_series WHERE comicvine_id=@cv_series_id)), @meta_ref, datetime('now'))
     ON CONFLICT(comicvine_id) DO UPDATE SET
       cv_series_id=excluded.cv_series_id, issue_number=excluded.issue_number, name=excluded.name,
       meta_source=COALESCE(cv_issues.meta_source, excluded.meta_source),
       meta_ref=COALESCE(cv_issues.meta_ref, excluded.meta_ref),
       cover_date=COALESCE(cv_issues.cover_date, excluded.cover_date),
       store_date=COALESCE(cv_issues.store_date, excluded.store_date)`
  ).run({
    id: i.id, cv_series_id: i.cv_series_id,
    issue_number: locked.has('issue_number') ? prev.issue_number : (i.issue_number ?? i.number ?? null),
    name: locked.has('name') ? prev.name : (i.name ?? null),
    cover_date: i.cover_date ?? null, store_date: i.store_date ?? null,
    has_detail: i.has_detail ? 1 : 0,
    meta_source: i.meta_source ?? null, meta_ref: i.meta_ref != null ? String(i.meta_ref) : null,
  });
  return i.id;
}

export function setCvIssueDetail(db, comicvineId, {
  cover_date = null, store_date = null, description = null, credits = null,
  site_detail_url = null, image_url = null,
  character_credits = null, team_credits = null, location_credits = null,
  story_arc_credits = null, associated_images = null,
  metron,
} = {}) {
  const asJson = (v) => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v));
  const prev = db.prepare('SELECT * FROM cv_issues WHERE comicvine_id=?').get(comicvineId);
  const locked = userLockedFields(prev);
  const base = {
    cover_date, store_date, description,
    credits: credits ? JSON.stringify(credits) : null,
    site_detail_url, image_url,
    character_credits: asJson(character_credits), team_credits: asJson(team_credits),
    location_credits: asJson(location_credits), story_arc_credits: asJson(story_arc_credits),
    associated_images: asJson(associated_images),
  };
  // Hand-edited columns keep their values through detail refreshes.
  const baseCols = Object.keys(base).filter((c) => !locked.has(c));
  const n = db.prepare(
    `UPDATE cv_issues SET ${baseCols.map((c) => `${c}=?`).join(', ')},
     has_detail=1, cached_at=datetime('now') WHERE comicvine_id=?`
  ).run(...baseCols.map((c) => base[c]), comicvineId).changes;
  // Enrichment answered (object = data, null = checked miss). Absent key =
  // enrichment off/unsupported — leave whatever a prior fetch stored.
  const json = (a) => (Array.isArray(a) && a.length ? JSON.stringify(a) : null);
  if (metron !== undefined) {
    const mbase = {
      metron_price: metron?.price ?? null,
      metron_upc: metron?.upc || null,
      metron_story_titles: metron?.story_titles?.length ? JSON.stringify(metron.story_titles) : null,
      metron_reprints: metron?.reprints?.length ? JSON.stringify(metron.reprints) : null,
      metron_isbn: metron?.isbn || null,
      metron_sku: metron?.sku || null,
      metron_foc_date: metron?.foc_date ?? null,
      metron_variants: metron?.variants?.length ? JSON.stringify(metron.variants) : null,
      metron_cover_hash: metron?.cover_hash ?? null,
      metron_rating: metron?.rating ?? null,
      metron_characters: json(metron?.characters),
      metron_teams: json(metron?.teams),
      metron_arcs: json(metron?.arcs),
      metron_universes: json(metron?.universes),
      metron_credits: json(metron?.credits),
      metron_description: metron?.description ?? null,
      metron_title: metron?.title || null,
      metron_alt_number: metron?.alt_number || null,
      metron_page_count: metron?.page_count != null ? String(metron.page_count) : null,
      metron_imprint: metron?.imprint || null,
      metron_publisher: metron?.publisher ? JSON.stringify(metron.publisher) : null,
      metron_resource_url: metron?.resource_url || null,
      metron_image: metron?.image || null,
      metron_gcd_id: metron?.gcd_id != null ? String(metron.gcd_id) : null,
    };
    const mcols = Object.keys(mbase).filter((c) => !locked.has(c));
    db.prepare(
      `UPDATE cv_issues SET ${mcols.map((c) => `${c}=?`).join(', ')},
       metron_checked=datetime('now') WHERE comicvine_id=?`
    ).run(...mcols.map((c) => mbase[c]), comicvineId);
  }
  return n;
}

// ---- Metadata editor -----------------------------------------------------
// User edits write straight to the display columns AND record the field names
// in user_fields — every sync path above skips locked columns, so edits
// survive refresh/match/enrichment until reset.

const SERIES_EDITABLE = new Set(['name', 'publisher', 'start_year', 'description', 'deck', 'image_url', 'aliases',
  'metron_rating', 'metron_status', 'metron_year_end', 'metron_series_type', 'metron_imprint', 'metron_genres']);
const ISSUE_EDITABLE = new Set(['name', 'issue_number', 'cover_date', 'store_date', 'description',
  'metron_price', 'metron_upc', 'metron_isbn', 'metron_rating', 'metron_story_titles']);

function applyUserEdit(db, table, idCol, id, patch, allowed) {
  const row = db.prepare(`SELECT user_fields FROM ${table} WHERE ${idCol}=?`).get(id);
  if (!row) return { error: 'not found' };
  const locked = userLockedFields(row);
  const cols = [];
  const vals = [];
  for (const [k, raw] of Object.entries(patch || {})) {
    if (!allowed.has(k)) continue;
    const v = Array.isArray(raw) ? (raw.length ? JSON.stringify(raw) : null)
      : raw === '' || raw == null ? null : String(raw);
    cols.push(k); vals.push(v); locked.add(k);
  }
  if (!cols.length) return { error: 'no editable fields in patch' };
  db.prepare(
    `UPDATE ${table} SET ${cols.map((c) => `${c}=?`).join(', ')}, user_fields=? WHERE ${idCol}=?`
  ).run(...vals, JSON.stringify([...locked]), id);
  return { updated: cols };
}

export function updateCvSeriesUser(db, comicvineId, patch) {
  return applyUserEdit(db, 'cv_series', 'comicvine_id', comicvineId, patch, SERIES_EDITABLE);
}
export function updateCvIssueUser(db, cvIssueId, patch) {
  return applyUserEdit(db, 'cv_issues', 'comicvine_id', cvIssueId, patch, ISSUE_EDITABLE);
}
/** Drop all locks — the next refresh restores source values. */
export function resetCvSeriesUser(db, comicvineId) {
  return db.prepare('UPDATE cv_series SET user_fields=NULL WHERE comicvine_id=?').run(comicvineId).changes;
}
export function resetCvIssueUser(db, cvIssueId) {
  return db.prepare('UPDATE cv_issues SET user_fields=NULL WHERE comicvine_id=?').run(cvIssueId).changes;
}

/** A queue row with its catalog issue's dates. The row itself holds none, so
 *  without this a file pattern's {date} came out empty and a search could not
 *  tell which volume a release was from. A "cvissue:<id>" row names its issue;
 *  any other row is matched by number within the series' volume. */
export function withIssueDates(db, issue, cvSeriesId = null) {
  if (!issue || issue.cover_date || issue.store_date) return issue;
  const id = Number((/^cvissue:(\d+)$/.exec(String(issue.url || '')) || [])[1]) || null;
  const ci = (id && getCvIssue(db, id))
    || (cvSeriesId && issue.issue_number != null
      && (db.prepare('SELECT * FROM cv_issues WHERE cv_series_id=? AND issue_number=?').get(cvSeriesId, String(issue.issue_number))
        // The two may spell it differently: "001" and "1".
        || listCvIssues(db, cvSeriesId).find((c) => normalizeNumber(c.issue_number) === normalizeNumber(issue.issue_number))));
  return ci ? { ...issue, cover_date: ci.cover_date, store_date: ci.store_date } : issue;
}

export function getCvIssue(db, comicvineId) {
  return db.prepare('SELECT * FROM cv_issues WHERE comicvine_id=?').get(comicvineId);
}

export function listCvIssues(db, cvSeriesId) {
  return db.prepare('SELECT * FROM cv_issues WHERE cv_series_id=? ORDER BY CAST(issue_number AS REAL), issue_number').all(cvSeriesId);
}

/** The issue numbers of a volume that carry letters ("65.deaths", "16.hu"), normalized. */
export function letteredNumbers(db, cvSeriesId) {
  if (!cvSeriesId) return new Set();
  return new Set(db.prepare("SELECT issue_number FROM cv_issues WHERE cv_series_id=? AND issue_number GLOB '*[0-9]*[A-Za-z]*'").pluck().all(cvSeriesId).map(normalizeNumber));
}

export function linkFileCvIssue(db, path, cvIssueId) {
  return db.prepare('UPDATE library_files SET cv_issue_id=? WHERE path=?').run(cvIssueId ?? null, path).changes;
}

export function getSeriesByCvId(db, cvId) {
  return db.prepare('SELECT * FROM series WHERE cv_id=?').get(cvId);
}

// Set (or clear, with null) a comic's explicit folder on disk.
export function setSeriesPath(db, id, folder) {
  const v = folder && String(folder).trim() ? String(folder).trim() : null;
  return db.prepare('UPDATE series SET path=? WHERE id=?').run(v, id).changes;
}

// Split a newline/comma-separated aliases string into a clean list.
export function parseAliases(s) {
  return String(s || '').split(/[\n,]/).map((a) => a.trim()).filter(Boolean);
}

// Set a comic's user alternative names (newline-separated; empty clears).
export function setSeriesAliases(db, id, aliases) {
  const list = Array.isArray(aliases) ? aliases : parseAliases(aliases);
  const v = list.length ? list.join('\n') : null;
  db.prepare('UPDATE series SET aliases=? WHERE id=?').run(v, id);
  return list;
}

// All names to search a download source under: the display title first, then
// ComicVine's aliases, then the user's — deduped (case-insensitively).
export function seriesSearchNames(db, seriesId) {
  const s = db.prepare('SELECT title, cv_id, aliases FROM series WHERE id=?').get(seriesId);
  if (!s) return [];
  const cv = s.cv_id ? db.prepare('SELECT name, aliases FROM cv_series WHERE comicvine_id=?').get(s.cv_id) : null;
  const names = [cv?.name || s.title, ...parseAliases(cv?.aliases), ...parseAliases(s.aliases)];
  const seen = new Set(), out = [];
  for (const n of names) { const k = n.toLowerCase(); if (n && !seen.has(k)) { seen.add(k); out.push(n); } }
  return out;
}

// Create a ComicVine-originated series. Uses a synthetic
// url so the NOT NULL/UNIQUE url column is satisfied without schema surgery.
export function createCvSeries(db, { cvId, title, publisher = null, year = null, coverUrl = null }) {
  const url = 'cv:' + cvId;
  const existing = db.prepare('SELECT id FROM series WHERE url=?').get(url);
  if (existing) {
    db.prepare("UPDATE series SET followed=1, monitor='all', monitor_from=NULL, cv_id=?, cv_locked=1 WHERE id=?").run(cvId, existing.id);
    return existing.id;
  }
  const info = db.prepare(
    "INSERT INTO series (title, url, publisher, year, cover_url, cv_id, cv_locked, followed, monitor) VALUES (?,?,?,?,?,?,1,1,'all')"
  ).run(title, url, publisher, year, coverUrl, cvId);
  return info.lastInsertRowid;
}

// Create (or reuse) a synthetic issue row on a ComicVine series so a CV issue can
// be queued for download without any catalog series. url `cvissue:<cvIssueId>`
// keeps the NOT NULL/UNIQUE url column happy; sources resolve the actual file.
export function ensureCvIssueRow(db, { seriesId, cvIssueId, number = null, title = null }) {
  const url = 'cvissue:' + cvIssueId;
  const existing = db.prepare('SELECT id FROM issues WHERE url=?').get(url);
  if (existing) return existing.id;
  // An API caller may give only the catalog issue id; the cached issue knows
  // its number, and without one the file would be named "- #" and never tagged.
  if (number == null) number = getCvIssue(db, cvIssueId)?.issue_number ?? null;
  return db.prepare('INSERT INTO issues (series_id, title, issue_number, url) VALUES (?,?,?,?)')
    .run(seriesId, title || ('#' + (number ?? '?')), number != null ? String(number) : null, url).lastInsertRowid;
}

// ---- Persistent application log ---------------------------------------
export function insertLog(db, { ts, level, category = null, message }) {
  return db.prepare('INSERT INTO logs (ts, level, category, message) VALUES (?,?,?,?)').run(ts, level, category, String(message)).lastInsertRowid;
}
export function listLogsDb(db, { level = 'all', category = 'all', limit = 300 } = {}) {
  const lim = Math.max(1, Math.min(1000, limit));
  const where = [], params = [];
  if (level !== 'all') { where.push('level=?'); params.push(level); }
  if (category !== 'all') { where.push('category=?'); params.push(category); }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  return db.prepare(`SELECT ts, level, category, message FROM logs ${clause} ORDER BY id DESC LIMIT ?`).all(...params, lim);
}
export function logCategoriesDb(db) {
  return db.prepare("SELECT DISTINCT category FROM logs WHERE category IS NOT NULL AND category<>'' ORDER BY category").all().map((r) => r.category);
}
export function clearLogsDb(db) { return db.prepare('DELETE FROM logs').run().changes; }
export function logCountsDb(db) {
  const c = { error: 0, warn: 0, info: 0 };
  for (const r of db.prepare('SELECT level, COUNT(*) n FROM logs GROUP BY level').all()) c[r.level] = r.n;
  return c;
}
export function pruneLogs(db, keep = 3000) {
  return db.prepare('DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT ?)').run(keep).changes;
}

// ---- Library import candidates ----------------------------------------
export function clearImportCandidates(db, { keepImported = true } = {}) {
  return db.prepare(keepImported ? "DELETE FROM import_candidates WHERE status<>'imported'" : 'DELETE FROM import_candidates').run().changes;
}
export function upsertImportCandidate(db, c) {
  return db.prepare(`INSERT INTO import_candidates
    (folder,name,year,publisher,file_count,cv_id,cv_name,cv_year,cv_image,confidence,status,series_type,library_id,handler,scanned_at)
    VALUES (@folder,@name,@year,@publisher,@file_count,@cv_id,@cv_name,@cv_year,@cv_image,@confidence,@status,@series_type,@library_id,@handler,datetime('now'))
    ON CONFLICT(folder) DO UPDATE SET name=excluded.name,year=excluded.year,publisher=excluded.publisher,
      file_count=excluded.file_count,cv_id=excluded.cv_id,cv_name=excluded.cv_name,cv_year=excluded.cv_year,
      cv_image=excluded.cv_image,confidence=excluded.confidence,status=excluded.status,series_type=excluded.series_type,library_id=excluded.library_id,handler=excluded.handler,scanned_at=datetime('now')`)
    .run({ name: null, year: null, publisher: null, file_count: 0, cv_id: null, cv_name: null, cv_year: null, cv_image: null, confidence: 'none', status: 'review', series_type: null, library_id: null, handler: null, ...c });
}
export function listImportCandidates(db) {
  return db.prepare(`SELECT * FROM import_candidates ORDER BY
    CASE status WHEN 'review' THEN 0 WHEN 'ready' THEN 1 WHEN 'skipped' THEN 2 ELSE 3 END,
    CASE confidence WHEN 'none' THEN 0 WHEN 'low' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, name`).all();
}
export function getImportCandidate(db, id) {
  return db.prepare('SELECT * FROM import_candidates WHERE id=?').get(id);
}
export function setImportCandidateMatch(db, id, { cvId, cvName = null, cvYear = null, cvImage = null, confidence = 'manual', status = 'ready' } = {}) {
  return db.prepare('UPDATE import_candidates SET cv_id=?, cv_name=?, cv_year=?, cv_image=?, confidence=?, status=? WHERE id=?')
    .run(cvId ?? null, cvName, cvYear, cvImage, confidence, status, id).changes;
}
export function setImportCandidateStatus(db, id, status) {
  return db.prepare('UPDATE import_candidates SET status=? WHERE id=?').run(status, id).changes;
}
export function readyImportCandidates(db) {
  return db.prepare("SELECT * FROM import_candidates WHERE status='ready' ORDER BY id").all();
}

export function setSeriesCv(db, seriesId, cvId, { locked = 0 } = {}) {
  // Picks belong to the volume's issues: a different volume means they no
  // longer apply (and would show as phantom "picked issues" on the series).
  const cur = db.prepare('SELECT cv_id FROM series WHERE id=?').get(seriesId);
  if (cur && cur.cv_id != null && Number(cur.cv_id) !== Number(cvId)) db.prepare('DELETE FROM issue_picks WHERE series_id=?').run(seriesId);
  return db.prepare('UPDATE series SET cv_id=?, cv_locked=? WHERE id=?').run(cvId, locked ? 1 : 0, seriesId).changes;
}

export function clearSeriesCv(db, seriesId) {
  db.prepare('DELETE FROM issue_picks WHERE series_id=?').run(seriesId);
  return db.prepare('UPDATE series SET cv_id=NULL, cv_locked=0 WHERE id=?').run(seriesId).changes;
}

// Owned (has a valid file) or followed series that still need a CV match.
// A locked match (manually chosen) is never re-matched automatically.
// Self-described types carry their own metadata — never swept for a CV match.
export function seriesNeedingCvMatch(db, { includeMatched = false } = {}) {
  const selfDescribed = [...SELF_DESCRIBED_TYPES];
  return db.prepare(`
    SELECT s.* FROM series s
    WHERE (s.followed=1 OR EXISTS(SELECT 1 FROM library_files lf WHERE lf.series_id=s.id AND lf.valid=1))
      AND s.cv_locked=0
      ${includeMatched ? '' : 'AND s.cv_id IS NULL'}
      ${selfDescribed.length ? `AND COALESCE(s.type,'comic') NOT IN (${selfDescribed.map(() => '?').join(',')})` : ''}
    ORDER BY s.title`).all(...selfDescribed);
}

// Stop tracking a comic: drop its file index and remove it from the collection.
// A CV-only row (no catalog source) is deleted outright — as is a self-described
// row, whose series/issues exist only to mirror files (the owning plugin's scan
// re-creates them if the files are still on disk); an adopted catalog row is
// kept but unfollowed/unlinked so it leaves the collection.
// Does NOT touch files on disk. Returns the file paths that were indexed.
export function untrackSeries(db, id) {
  const series = getSeriesById(db, id);
  if (!series) return { removed: false, files: [] };
  const files = db.prepare('SELECT path FROM library_files WHERE series_id=?').all(id).map((r) => r.path);
  db.prepare('DELETE FROM library_files WHERE series_id=?').run(id);
  // Picks and personal follows go with the series — a stale skip left behind
  // would silently apply if the same volume were added again.
  db.prepare('DELETE FROM issue_picks WHERE series_id=?').run(id);
  db.prepare('DELETE FROM user_follows WHERE series_id=?').run(id);
  if (String(series.url).startsWith('cv:') || SELF_DESCRIBED_TYPES.has(series.type || 'comic')) {
    db.prepare('DELETE FROM issues WHERE series_id=?').run(id);
    db.prepare('DELETE FROM series WHERE id=?').run(id);
  } else {
    db.prepare("UPDATE series SET followed=0, monitor='none', monitor_from=NULL, cv_id=NULL, cv_locked=0, path=NULL WHERE id=?").run(id);
  }
  return { removed: true, files };
}

// Fold series row `dropId` into `keepId` — both point at the same ComicVine
// volume (a copy added straight from ComicVine while the folder-backed row was
// matched elsewhere). Files, wanted rows, follows, grabs and scan overrides
// move over; the keeper inherits a folder/year/publisher it lacks, stays
// followed if either was, and its `cv:` url is brought in line with its
// volume. The dropped row goes first so the keeper can take its url.
export function mergeSeriesRows(db, keepId, dropId) {
  if (keepId === dropId) return false;
  const keep = getSeriesById(db, keepId), drop = getSeriesById(db, dropId);
  if (!keep || !drop) return false;
  db.transaction(() => {
    db.prepare('UPDATE library_files SET series_id=? WHERE series_id=?').run(keepId, dropId);
    db.prepare('UPDATE issues SET series_id=? WHERE series_id=?').run(keepId, dropId);
    db.prepare('INSERT OR IGNORE INTO user_follows (user_id, series_id) SELECT user_id, ? FROM user_follows WHERE series_id=?').run(keepId, dropId);
    db.prepare('DELETE FROM user_follows WHERE series_id=?').run(dropId);
    for (const t of ['grabs', 'import_history', 'import_candidates', 'issue_picks']) {
      try { db.prepare(`UPDATE ${t} SET series_id=? WHERE series_id=?`).run(keepId, dropId); } catch { /* table or column absent */ }
    }
    db.prepare('DELETE FROM series WHERE id=?').run(dropId);
    // The keeper inherits the wider policy: anything beats 'none'.
    const keepNone = (keep.monitor || 'none') === 'none', dropNone = (drop.monitor || 'none') === 'none';
    const monitor = keepNone && !dropNone ? drop.monitor : (keep.monitor || (keep.followed ? 'all' : 'none'));
    const monitorFrom = monitor === 'new' ? (keepNone ? drop.monitor_from : keep.monitor_from) : null;
    db.prepare(`UPDATE series SET followed = MAX(followed, ?), restricted = MAX(restricted, ?), monitor = ?, monitor_from = ?, path = COALESCE(path, ?), year = COALESCE(year, ?), publisher = COALESCE(publisher, ?),
                url = CASE WHEN url LIKE 'cv:%' AND cv_id IS NOT NULL THEN 'cv:' || cv_id ELSE url END WHERE id=?`)
      .run(drop.followed ? 1 : 0, drop.restricted ? 1 : 0, monitor, monitorFrom, drop.path || null, drop.year || null, drop.publisher || null, keepId);
  })();
  return true;
}

export function resetDownloading(db) {
  db.prepare("UPDATE issues SET status='pending' WHERE status='downloading'").run();
}

// Update series metadata parsed from the series page, without clobbering
// existing values when a field is absent (COALESCE keeps the current value).
export function setSeriesMeta(db, id, { year = null, publisher = null } = {}) {
  db.prepare('UPDATE series SET year = COALESCE(?, year), publisher = COALESCE(?, publisher) WHERE id = ?')
    .run(year, publisher, id);
}

export function setSeriesComplete(db, id, complete = 1) {
  db.prepare('UPDATE series SET complete=? WHERE id=?').run(complete ? 1 : 0, id);
}

// Newest issue number ComicVine knows for the series — the default watermark
// for 'new' ("from the latest issue onward").
function newestIssueNumber(db, seriesId) {
  const r = db.prepare(`SELECT MAX(${NUMBER_VALUE}) n FROM cv_issues ci
    JOIN series s ON s.cv_id = ci.cv_series_id WHERE s.id = ?
    AND ${PLAIN_NUMBER}`).get(seriesId); // not "2026 Annual"
  return r?.n == null ? null : String(r.n);
}
const numText = (v) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) ? String(n) : null; };

// The monitoring policy — see the migration notes on series.monitor. 'new'
// takes a starting issue number (`from`); when none is given it starts at the
// newest issue ComicVine knows, i.e. "everything from here on". Keeps the
// legacy `followed` flag in sync, and parks queue rows that stop being wanted.
export function setMonitor(db, id, monitor, { from = null } = {}) {
  if (!MONITOR_STATES.includes(monitor)) throw new Error(`monitor must be one of ${MONITOR_STATES.join(', ')}`);
  const monitorFrom = monitor === 'new' ? (numText(from) ?? newestIssueNumber(db, id) ?? '0') : null;
  db.prepare('UPDATE series SET monitor=?, monitor_from=?, followed=? WHERE id=?')
    .run(monitor, monitorFrom, monitor === 'none' ? 0 : 1, id);
  parkUnwanted(db, id);
  return { monitor, monitor_from: monitorFrom, monitored: monitor === 'none' ? 0 : 1 };
}

// Legacy on/off flag (column named 'followed' for compatibility — plugins and
// the mobile apps read it): on = monitor everything, off = monitor nothing.
export function setFollowed(db, id, followed) {
  return setMonitor(db, id, followed ? 'all' : 'none');
}

// Queue rows that stopped being wanted go back to 'pending' (parked): a
// skipped issue must not keep downloading and a failed one must not keep
// retrying. Rows already moving (downloading/grabbed/tagging) finish on their
// own. Called after every policy or pick change.
export function parkUnwanted(db, seriesId) {
  return db.prepare(`UPDATE issues SET status='pending', error=NULL
    WHERE series_id=? AND status IN ('queued','failed') AND url LIKE 'cvissue:%'
      AND NOT EXISTS (SELECT 1 FROM wanted_issues w WHERE w.series_id = issues.series_id AND 'cvissue:' || w.cv_issue_id = issues.url)`)
    .run(seriesId).changes;
}

// Per-issue exceptions. `want` true/false stores the MINIMAL pick: a row only
// where the policy disagrees, so a later policy change is never shadowed by a
// stale exception (and a "want" on an issue the policy already wants is a
// no-op). `want` null clears the picks — back to the policy. A manual download
// of a skipped issue goes through here too and un-skips it.
export function setIssueWants(db, seriesId, cvIssueIds, want, { reason = 'manual', userId = null } = {}) {
  const ids = [...new Set((cvIssueIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return { changed: 0 };
  const inSeries = db.prepare('SELECT 1 FROM series s JOIN cv_issues ci ON ci.cv_series_id = s.cv_id WHERE s.id=? AND ci.comicvine_id=?');
  const policyWants = db.prepare(`SELECT ${POLICY_WANTS} AS p FROM series s JOIN cv_issues ci ON ci.cv_series_id = s.cv_id WHERE s.id=? AND ci.comicvine_id=?`);
  const up = db.prepare(`INSERT INTO issue_picks (cv_issue_id, series_id, want, reason, by_user) VALUES (?,?,?,?,?)
    ON CONFLICT(cv_issue_id) DO UPDATE SET series_id=excluded.series_id, want=excluded.want, reason=excluded.reason, by_user=excluded.by_user, created_at=datetime('now')`);
  const del = db.prepare('DELETE FROM issue_picks WHERE cv_issue_id=?');
  let changed = 0;
  db.transaction(() => {
    for (const cvid of ids) {
      if (!inSeries.get(seriesId, cvid)) continue;
      if (want == null) { changed += del.run(cvid).changes; continue; }
      const policy = Number(policyWants.get(seriesId, cvid)?.p) === 1;
      if (policy === !!want) changed += del.run(cvid).changes; // the policy already agrees — no exception needed
      else { up.run(cvid, seriesId, want ? 1 : 0, reason, userId); changed++; }
    }
    parkUnwanted(db, seriesId);
  })();
  return { changed };
}

// Picks whose issue is now on disk are fulfilled: return the "want" ones (so
// whoever asked can be told) and drop them all — an owned issue needs no
// exception, and a stale row would show as a phantom pick on the series.
// `seriesId` null = the whole library (the nightly sweep).
export function fulfilPicks(db, seriesId = null) {
  const rows = db.prepare(`SELECT p.cv_issue_id, p.series_id, p.want, p.reason, p.by_user, ci.issue_number, ci.name,
      COALESCE(cv.name, s.title) series_title
    FROM issue_picks p
    JOIN series s ON s.id = p.series_id
    LEFT JOIN cv_issues ci ON ci.comicvine_id = p.cv_issue_id
    LEFT JOIN cv_series cv ON cv.comicvine_id = s.cv_id
    WHERE ${seriesId != null ? 'p.series_id = ? AND ' : ''}EXISTS (SELECT 1 FROM library_files lf WHERE lf.cv_issue_id = p.cv_issue_id AND lf.valid = 1)`)
    .all(...(seriesId != null ? [seriesId] : []));
  if (rows.length) db.prepare('DELETE FROM issue_picks WHERE cv_issue_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(rows.map((r) => r.cv_issue_id)));
  return rows.filter((r) => r.want === 1);
}

export function clearIssuePicks(db, seriesId) {
  const n = db.prepare('DELETE FROM issue_picks WHERE series_id=?').run(seriesId).changes;
  parkUnwanted(db, seriesId);
  return n;
}

// Want state of specific issues of a series, for a UI to patch its rows after
// a change: { cv_issue_id, wanted, why ('policy'|'pick'|null), pick ('want'|'skip'|null), reason }.
export function wantStates(db, seriesId, cvIssueIds) {
  const ids = [...new Set((cvIssueIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return [];
  const w = db.prepare('SELECT cv_issue_id, why, reason FROM wanted_issues WHERE series_id=? AND cv_issue_id IN (SELECT value FROM json_each(?))').all(seriesId, JSON.stringify(ids));
  const p = db.prepare('SELECT cv_issue_id, want, reason FROM issue_picks WHERE cv_issue_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids));
  const wm = new Map(w.map((r) => [r.cv_issue_id, r])), pm = new Map(p.map((r) => [r.cv_issue_id, r]));
  return ids.map((id) => {
    const wr = wm.get(id), pr = pm.get(id);
    return { cv_issue_id: id, wanted: !!wr, why: wr ? wr.why : null, pick: pr ? (pr.want ? 'want' : 'skip') : null, reason: pr ? pr.reason : null };
  });
}

// Wanted issues per series, for a bounded id list — { seriesId: n }.
export function wantedCounts(db, seriesIds) {
  const ids = [...new Set((seriesIds || []).map(Number).filter(Boolean))];
  const out = {};
  if (!ids.length) return out;
  for (const r of db.prepare('SELECT series_id, COUNT(*) n FROM wanted_issues WHERE series_id IN (SELECT value FROM json_each(?)) GROUP BY series_id').all(JSON.stringify(ids))) out[r.series_id] = r.n;
  return out;
}

// PERSONAL follow: this user's pull list. No effect on automation.
export function setUserFollow(db, userId, seriesId, follow) {
  if (follow) db.prepare('INSERT OR IGNORE INTO user_follows (user_id, series_id) VALUES (?, ?)').run(userId, seriesId);
  else db.prepare('DELETE FROM user_follows WHERE user_id=? AND series_id=?').run(userId, seriesId);
}

export function listFollowed(db) {
  return db.prepare('SELECT * FROM series WHERE followed=1 ORDER BY title').all();
}

// Re-queue every failed issue (clearing its error). Returns how many.
// `restricted: false` leaves the issues of restricted series alone: whoever asks can't see them.
const visibleOnly = (restricted) => (restricted ? '' : ' AND series_id NOT IN (SELECT id FROM series WHERE restricted=1)');
export function requeueFailed(db, id = null, { restricted = true } = {}) {
  // All failed issues, or just one (the queue row's per-item Retry).
  if (id != null) return db.prepare("UPDATE issues SET status='queued', error=NULL WHERE status='failed' AND id=?").run(id).changes;
  return db.prepare(`UPDATE issues SET status='queued', error=NULL WHERE status='failed'${visibleOnly(restricted)}`).run().changes;
}

// Forget failed downloads: reset them to 'pending' (available) and drop the error.
export function clearFailed(db, { restricted = true } = {}) {
  return db.prepare(`UPDATE issues SET status='pending', error=NULL WHERE status='failed'${visibleOnly(restricted)}`).run().changes;
}

// Active queue: downloading first, then tagging, then queued, then failed (capped).
export function listQueue(db, limit = 200) {
  return db.prepare(
    `SELECT i.id, i.title, i.status, i.error, i.series_id, COALESCE(cv.name, s.title) AS series_title,
       (SELECT g.id FROM grabs g WHERE g.issue_id = i.id AND g.status='active' ORDER BY g.id DESC LIMIT 1) AS grab_id
     FROM issues i JOIN series s ON s.id = i.series_id
     LEFT JOIN cv_series cv ON cv.comicvine_id = s.cv_id
     WHERE i.status IN ('queued','downloading','grabbed','tagging','failed')
     ORDER BY CASE i.status WHEN 'downloading' THEN 0 WHEN 'grabbed' THEN 1 WHEN 'tagging' THEN 2 WHEN 'queued' THEN 3 ELSE 4 END, i.id
     LIMIT ?`
  ).all(limit);
}

export function queuedCount(db) {
  return db.prepare("SELECT COUNT(*) n FROM issues WHERE status IN ('queued','downloading','grabbed','tagging')").get().n;
}

// Remove still-queued issues from the queue (back to pending). Returns how many.
export function cancelQueued(db, { restricted = true } = {}) {
  return db.prepare(`UPDATE issues SET status='pending' WHERE status='queued'${visibleOnly(restricted)}`).run().changes;
}

export function cancelIssue(db, id) {
  return db.prepare("UPDATE issues SET status='pending' WHERE id=? AND status='queued'").run(id).changes;
}

// Reset the given issues for re-download (even if 'done'): return their current
// file paths, then clear status to 'pending' and forget the file path. Issues
// already in flight (downloading/tagging/grabbed) are left alone — resetting
// them would start a second concurrent download while the first still imports.
const IN_FLIGHT = "('downloading','tagging','grabbed')";
export function clearIssuesForRedownload(db, ids) {
  if (!ids || !ids.length) return [];
  const ph = ids.map(() => '?').join(',');
  const paths = db.prepare(`SELECT file_path FROM issues WHERE id IN (${ph}) AND status NOT IN ${IN_FLIGHT}`)
    .all(...ids).map((r) => r.file_path).filter(Boolean);
  db.prepare(`UPDATE issues SET status='pending', file_path=NULL, error=NULL WHERE id IN (${ph}) AND status NOT IN ${IN_FLIGHT}`).run(...ids);
  return paths;
}



/** Queue wanted issues (rows of listWantedIssues). All or none: a row left
 *  behind unqueued counts as searched, and would never get its turn. */
export function queueWanted(db, items) {
  return db.transaction(() => {
    const ids = items.map((it) => ensureCvIssueRow(db, { seriesId: it.series_id, cvIssueId: it.cv_issue_id, number: it.issue_number, title: it.issue_name }));
    queueIssues(db, ids);
    return ids;
  })();
}
