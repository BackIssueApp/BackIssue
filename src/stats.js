// Collection + ComicVine statistics for the Stats page. Pure read-only queries
// over the existing schema — no new tables. "Collection series" means the same
// scope the sidebar uses: a series you follow OR own at least one valid file for.
import { cvKey } from './cv.js';
import { enabledMetadataProviders } from './metadata.js';
import { SELF_DESCRIBED_TYPES } from './db.js';

// A series counts toward the collection if followed or backed by a valid file.
// The IN-list form lets SQLite walk just those series; a correlated EXISTS
// probed every row of a catalog that can hold hundreds of thousands.
const IN_COLLECTION = `(s.followed=1 OR s.id IN (SELECT series_id FROM library_files WHERE valid=1))`;

// SQL fragment: is s a self-described (plugin-typed) series? Those carry their
// own metadata — they're "resolved", never lumped in with unmatched comics.
const selfDescribedSql = () => {
  const types = [...SELF_DESCRIBED_TYPES];
  return types.length ? `s.type IN (${types.map((t) => `'${t}'`).join(',')})` : '0';
};

/** The metadata sources in use, and whether the first has a key: the part that
 *  depends on settings and plugins, which a worker thread does not have. */
export function metadataInUse(config) {
  let ids = [];
  try { ids = enabledMetadataProviders(config).map((p) => p.id); } catch { ids = ['hosted']; }
  return { ids, key: !!cvKey(config.comicvineKeys) };
}

export function collectionStats(db, config = {}, { includeRestricted = true, sources = metadataInUse(config) } = {}) {
  // Titles of restricted series must not reach viewers without
  // library.restricted: the gaps table and recent-imports list are filtered.
  // Aggregate counts (files, publishers) stay global — numbers, not titles.
  const noR = includeRestricted ? '' : 'AND s.restricted = 0';
  // ---- Files: totals, health, pages, size ----
  const files = db.prepare(`SELECT
    COUNT(*) total, COALESCE(SUM(size),0) bytes, COALESCE(SUM(page_count),0) pages,
    SUM(CASE WHEN valid=1 THEN 1 ELSE 0 END) valid,
    SUM(CASE WHEN valid=0 THEN 1 ELSE 0 END) corrupt,
    SUM(CASE WHEN valid=1 AND has_metadata=1 THEN 1 ELSE 0 END) tagged,
    SUM(CASE WHEN valid=1 AND has_metadata=0 THEN 1 ELSE 0 END) untagged
    FROM library_files`).get();

  // Format mix (by extension — after Convert/Verify these are honest).
  const fmt = db.prepare(`SELECT
    SUM(CASE WHEN LOWER(name) LIKE '%.cbz' OR LOWER(name) LIKE '%.zip' THEN 1 ELSE 0 END) cbz,
    SUM(CASE WHEN LOWER(name) LIKE '%.cbr' OR LOWER(name) LIKE '%.rar' THEN 1 ELSE 0 END) cbr,
    SUM(CASE WHEN LOWER(name) LIKE '%.pdf' THEN 1 ELSE 0 END) pdf
    FROM library_files WHERE valid=1`).get();
  const formats = { cbz: fmt.cbz || 0, cbr: fmt.cbr || 0, pdf: fmt.pdf || 0 };
  formats.other = Math.max(0, (files.valid || 0) - formats.cbz - formats.cbr - formats.pdf);

  // ---- Series: collection size, matched to CV, followed ----
  const series = db.prepare(`SELECT
    COUNT(*) total,
    SUM(CASE WHEN s.cv_id IS NOT NULL THEN 1 ELSE 0 END) matched,
    SUM(CASE WHEN ${selfDescribedSql()} THEN 1 ELSE 0 END) selfdesc,
    SUM(CASE WHEN s.followed=1 THEN 1 ELSE 0 END) followed
    FROM series s WHERE ${IN_COLLECTION}`).get();

  const ownedIssues = db.prepare(
    `SELECT COUNT(DISTINCT cv_issue_id) c FROM library_files WHERE valid=1 AND cv_issue_id IS NOT NULL`,
  ).get().c;

  // ---- By-publisher rollup (matched → CV publisher; else Unmatched/Unknown) ----
  const byPublisher = db.prepare(`SELECT
      COALESCE(cv.publisher, CASE WHEN ${selfDescribedSql()} THEN COALESCE(s.publisher, 'Unknown')
        WHEN s.cv_id IS NULL THEN 'Unmatched' ELSE 'Unknown' END) publisher,
      COUNT(DISTINCT s.id) series,
      COUNT(DISTINCT CASE WHEN lf.valid=1 AND lf.cv_issue_id IS NOT NULL THEN lf.cv_issue_id END) issues,
      COUNT(CASE WHEN lf.valid=1 THEN 1 END) files,
      COALESCE(SUM(CASE WHEN lf.valid=1 THEN lf.size ELSE 0 END),0) bytes
    FROM series s
    LEFT JOIN cv_series cv ON cv.comicvine_id=s.cv_id
    LEFT JOIN library_files lf ON lf.series_id=s.id
    WHERE ${IN_COLLECTION}
    GROUP BY 1
    ORDER BY issues DESC, series DESC`).all();

  // ---- Completion & gaps (matched series: CV-owned vs CV-total) ----
  const comp = db.prepare(`SELECT s.id, COALESCE(cv.name, s.title) title,
      (SELECT COUNT(*) FROM cv_issues ci WHERE ci.cv_series_id=s.cv_id) total,
      (SELECT COUNT(DISTINCT lf.cv_issue_id) FROM library_files lf
        WHERE lf.series_id=s.id AND lf.valid=1 AND lf.cv_issue_id IS NOT NULL) owned
    FROM series s LEFT JOIN cv_series cv ON cv.comicvine_id=s.cv_id
    WHERE s.cv_id IS NOT NULL AND ${IN_COLLECTION} ${noR}`).all();

  let complete = 0, incomplete = 0, missingIssues = 0, cvIssuesTotal = 0;
  const gaps = [];
  for (const r of comp) {
    const total = r.total || 0;
    const owned = Math.min(r.owned || 0, total);
    const missing = Math.max(0, total - owned);
    cvIssuesTotal += total;
    if (total > 0 && owned >= total) complete++;
    else if (total > 0) { incomplete++; if (missing > 0) gaps.push({ id: r.id, title: r.title, owned, total, missing }); }
    missingIssues += missing;
  }
  gaps.sort((a, b) => b.missing - a.missing);
  const topGaps = gaps.slice(0, 12);

  // ---- ComicVine usage: cache depth + linkage + key count ----
  const cv = db.prepare(`SELECT
    (SELECT COUNT(*) FROM cv_series) volumes,
    (SELECT COUNT(*) FROM cv_issues) issues,
    (SELECT COUNT(*) FROM cv_issues WHERE has_detail=1) detailed`).get();
  const linkage = db.prepare(`SELECT
    SUM(CASE WHEN valid=1 AND cv_issue_id IS NOT NULL THEN 1 ELSE 0 END) linked,
    SUM(CASE WHEN valid=1 AND cv_issue_id IS NULL THEN 1 ELSE 0 END) unlinked
    FROM library_files`).get();
  // The sources actually in use, in order (the app-wide list). Only usable
  // ones are returned, falling back to the built-in service.
  const inUse = sources.ids;
  const primary = inUse[0] || 'hosted';
  const comicvine = {
    keys: primary === 'hosted' ? (sources.key ? 1 : 0) : 1,
    source: primary === 'hosted' ? 'hosted' : primary === 'comicvine' ? 'comicvine' : 'other',
    sources: inUse.length || 1,
    volumes: cv.volumes || 0,
    issues: cv.issues || 0,
    detailed: cv.detailed || 0,
    seriesMatched: series.matched || 0,
    // Self-described (plugin-typed) series carry their own metadata — they're
    // not "waiting for a ComicVine match".
    seriesUnmatched: Math.max(0, (series.total || 0) - (series.matched || 0) - (series.selfdesc || 0)),
    filesLinked: linkage.linked || 0,
    filesUnlinked: linkage.unlinked || 0,
  };

  // ---- Activity: downloads tracked as grabs (usenet/monitored sources) ----
  const grabTotals = db.prepare(`SELECT
    SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) active,
    SUM(CASE WHEN status='imported' THEN 1 ELSE 0 END) imported,
    SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed,
    COUNT(*) total FROM grabs`).get();
  // Imports per day for the last 14 days, zero-filled (UTC axis, matches stored ts).
  const perDay = db.prepare(`WITH RECURSIVE d(day) AS (
      SELECT date('now','-13 days') UNION ALL SELECT date(day,'+1 day') FROM d WHERE day < date('now'))
    SELECT d.day day, COUNT(g.id) n FROM d
      LEFT JOIN grabs g ON g.imported_at IS NOT NULL AND date(g.imported_at)=d.day
    GROUP BY d.day ORDER BY d.day`).all();
  // Recent imports name series in their titles — exclude restricted ones for
  // viewers without the permission (rows with no series link stay: no way to
  // tell, and grab titles for them are release names the user initiated).
  const recent = db.prepare(
    `SELECT g.title, g.imported_at FROM grabs g
      LEFT JOIN issues i ON i.id = g.issue_id
      LEFT JOIN series s ON s.id = COALESCE(i.series_id, g.series_id)
     WHERE g.imported_at IS NOT NULL ${includeRestricted ? '' : 'AND (s.id IS NULL OR s.restricted = 0)'}
     ORDER BY g.imported_at DESC LIMIT 8`,
  ).all();

  return {
    files: {
      total: files.total || 0, valid: files.valid || 0, corrupt: files.corrupt || 0,
      tagged: files.tagged || 0, untagged: files.untagged || 0,
      bytes: files.bytes || 0, pages: files.pages || 0, formats,
    },
    collection: {
      series: series.total || 0, followed: series.followed || 0,
      ownedIssues, byPublisher,
    },
    completion: { complete, incomplete, missingIssues, cvIssuesTotal, topGaps },
    comicvine,
    activity: {
      grabs: { active: grabTotals.active || 0, imported: grabTotals.imported || 0, failed: grabTotals.failed || 0, total: grabTotals.total || 0 },
      perDay, recent,
    },
  };
}
