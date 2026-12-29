// The Library search index: one row of normalised text per series, in an FTS5
// trigram table so a search is an index lookup that still finds text inside
// words, in any script.
//
// Upkeep is split up so the index can never break or slow down a write:
//  • new series and issues are found by id, which only ever grows: `series_to`
//    and `issues_to` say how far the index has read. An insert trigger would
//    make a big catalog sync several times slower;
//  • triggers (plain SQL, so they also fire for plugins, which write through
//    their own connections) note which existing series changed, in
//    series_search_dirty;
//  • core re-reads those series here, just before a search and in the
//    background. A series still waiting its turn is searched the slow way,
//    straight from its own row, so nothing is ever missing from the results.

// Bump when the indexed text changes shape: every series is then re-indexed.
const VERSION = 1;

// Letters that carry no separable accent, spelled the way people type them.
const PLAIN = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', đ: 'd', ð: 'd', ł: 'l', þ: 'th', ı: 'i' };

// Lower case, accents dropped, "&" on its own read as "and". Only the accents
// used with alphabets go: Japanese voicing marks tell different words apart.
function plain(text) {
  return String(text ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase()
    .replace(/[ßæœøđðłþı]/g, (c) => PLAIN[c])
    .replace(/(^|\s)&(?=\s|$)/g, '$1and');
}
const NOT_WORD = /[^\p{L}\p{N}\p{M}]+/gu;
const spaced = (s) => s.replace(NOT_WORD, ' ').trim();
const squashed = (s) => s.replace(NOT_WORD, '');

// "Spider-Man" is indexed as "spider man" and "spiderman". Padded with spaces,
// so a pattern starting with one matches the start of a word.
export function indexText(...parts) {
  const words = new Set();
  const joined = new Set();
  const lines = [];
  for (const part of parts.flat()) {
    const p = plain(part);
    const line = spaced(p);
    if (!line || words.has(line)) continue;
    words.add(line);
    lines.push(line);
    for (const w of p.split(/\s+/)) if (spaced(w).includes(' ')) joined.add(squashed(w));
  }
  return ` ${[...lines, ...joined].join(' ')} `;
}

// What the user typed → one group of alternative LIKE patterns per word (all
// words must match, in any order), plus the phrase for ranking. Null when there
// is nothing to look up ("???"). One or two letters match the start of a word
// only: inside words they are everywhere. Scripts written without spaces have
// no such starts, so there they match anywhere.
export function parseSearch(search) {
  const p = plain(search);
  const words = [...new Set(p.split(/\s+/))].filter((w) => squashed(w)).slice(0, 12);
  if (!words.length) return null;
  const pattern = (w) => (w.length < 3 && /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}]+$/u.test(w) ? `% ${w}%` : `%${w}%`);
  return {
    groups: words.map((w) => [...new Set([squashed(w), spaced(w)])].map(pattern)),
    phrase: spaced(p),
  };
}

export function migrateSearchIndex(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS series_search_dirty (series_id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS series_search_meta (version INTEGER NOT NULL, series_to INTEGER NOT NULL, issues_to INTEGER NOT NULL);`);
  if (db.prepare('SELECT version FROM series_search_meta').get()?.version !== VERSION) {
    db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS series_search;
        CREATE VIRTUAL TABLE series_search USING fts5(title, body, tokenize='trigram');
        DELETE FROM series_search_dirty;
        DELETE FROM series_search_meta;`);
      // Existing issues are read along with their series.
      db.prepare('INSERT INTO series_search_meta SELECT ?, 0, COALESCE(MAX(id), 0) FROM issues').run(VERSION);
    })();
  }
  // NOT EXISTS rather than OR IGNORE: inside a trigger, the conflict rule of
  // the statement that fired it wins.
  const mark = (from) => `INSERT INTO series_search_dirty (series_id) SELECT x.id FROM (${from}) x
      WHERE x.id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM series_search_dirty d WHERE d.series_id = x.id);`;
  const changed = (cols) => cols.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(' OR ');
  const triggers = {
    series_upd: `AFTER UPDATE OF title, publisher, type, cv_id ON series WHEN ${changed(['title', 'publisher', 'type', 'cv_id'])} BEGIN ${mark('SELECT NEW.id AS id')} END`,
    series_del: `AFTER DELETE ON series BEGIN ${mark('SELECT OLD.id AS id')} END`,
    issues_upd: `AFTER UPDATE OF title, series_id ON issues WHEN ${changed(['title', 'series_id'])} BEGIN ${mark('SELECT OLD.series_id AS id UNION SELECT NEW.series_id')} END`,
    issues_del: `AFTER DELETE ON issues BEGIN ${mark('SELECT OLD.series_id AS id')} END`,
    cv_ins: `AFTER INSERT ON cv_series BEGIN ${mark('SELECT id FROM series WHERE cv_id = NEW.comicvine_id')} END`,
    cv_upd: `AFTER UPDATE OF name, publisher ON cv_series WHEN ${changed(['name', 'publisher'])} BEGIN ${mark('SELECT id FROM series WHERE cv_id = NEW.comicvine_id')} END`,
    cv_del: `AFTER DELETE ON cv_series BEGIN ${mark('SELECT id FROM series WHERE cv_id = OLD.comicvine_id')} END`,
  };
  db.exec(Object.entries(triggers).map(([name, body]) =>
    `DROP TRIGGER IF EXISTS trg_search_${name}; CREATE TRIGGER trg_search_${name} ${body};`).join('\n'));
}

// Plugin types (books, audiobooks) keep the author in `publisher`, and their
// issues are the books themselves. A comic's own publisher is its download
// source's, which the grid never shows, so it is left out. Told apart by the
// stored type, not by which plugins happen to be loaded.
const OWN = "COALESCE(s.type, '') NOT IN ('', 'comic', 'manga')";

// The series the index is behind on, as a subquery of their ids.
export const PENDING_SQL = `SELECT series_id FROM series_search_dirty
  UNION ALL SELECT id FROM series WHERE id > (SELECT series_to FROM series_search_meta)
  UNION ALL SELECT series_id FROM issues WHERE id > (SELECT issues_to FROM series_search_meta)`;
export const searchIndexPending = (db) => !!db.prepare(`SELECT 1 FROM (${PENDING_SQL}) LIMIT 1`).get();

// Index up to about `limit` series that are new or changed. False when there
// was nothing to do, or another connection is writing: this never waits for
// it, the next call picks up from the same place.
export function updateSearchIndex(db, limit = 500) {
  if (!searchIndexPending(db)) return false;
  const wait = db.pragma('busy_timeout', { simple: true });
  db.pragma('busy_timeout = 0');
  try {
    return db.transaction(() => {
      const meta = db.prepare('SELECT series_to, issues_to FROM series_search_meta').get();
      const dirty = db.prepare('SELECT series_id FROM series_search_dirty LIMIT ?').pluck().all(limit);
      const added = db.prepare('SELECT id FROM series WHERE id > ? ORDER BY id LIMIT ?').pluck().all(meta.series_to, limit);
      const issues = db.prepare(`SELECT i.id, i.series_id, ${OWN} AS own FROM issues i JOIN series s ON s.id = i.series_id
        WHERE i.id > ? ORDER BY i.id LIMIT ?`).all(meta.issues_to, limit * 10);
      // A new issue in a series not read yet comes along with it.
      const ids = new Set([...dirty, ...added, ...issues.filter((i) => i.own && i.series_id <= meta.series_to).map((i) => i.series_id)]);
      db.prepare('UPDATE series_search_meta SET series_to = ?, issues_to = ?')
        .run(added.at(-1) ?? meta.series_to, issues.at(-1)?.id ?? db.prepare('SELECT MAX(id) FROM issues').pluck().get() ?? meta.issues_to);
      const read = db.prepare(`SELECT s.title, cv.name AS cv_name, cv.publisher AS cv_publisher, s.publisher,
          ${OWN} AS own
        FROM series s LEFT JOIN cv_series cv ON cv.comicvine_id = s.cv_id WHERE s.id = ?`);
      const titles = db.prepare('SELECT title FROM issues WHERE series_id = ?').pluck();
      const drop = db.prepare('DELETE FROM series_search WHERE rowid = ?');
      const add = db.prepare('INSERT INTO series_search (rowid, title, body) VALUES (?, ?, ?)');
      const done = db.prepare('DELETE FROM series_search_dirty WHERE series_id = ?');
      for (const id of ids) {
        const s = read.get(id);
        drop.run(id);
        if (s) {
          add.run(id, ` ${spaced(plain(s.cv_name || s.title))} `,
            indexText(s.cv_name, s.title, s.cv_publisher, s.own ? [s.publisher, ...titles.all(id)] : []));
        }
        done.run(id);
      }
      return true;
    }).immediate();
  } catch (e) {
    if (String(e?.code).startsWith('SQLITE_BUSY')) return false;
    throw e;
  } finally {
    db.pragma(`busy_timeout = ${wait}`);
  }
}

// Work through everything pending, yielding between batches: the first start
// after an upgrade, or a plugin's catalog sync, can leave hundreds of
// thousands of series to do.
let running = false;
export async function fillSearchIndex(db, { chunk = 100 } = {}) {
  if (running) return;
  running = true;
  try {
    while (db.open && updateSearchIndex(db, chunk)) await new Promise((r) => setImmediate(r));
  } finally { running = false; }
}

// SQL for one search: `ids` is a subquery of the matching series ids (all but
// those still pending) and `rank(id)` an expression that orders them best
// first: the exact title, a title starting with what was typed, a title with
// it at the start of a word, a title with every word, then any other match
// (author, publisher, a book inside the series).
export function searchIndexSql(search) {
  const q = parseSearch(search);
  if (!q) return null;
  const params = { sExact: ` ${q.phrase} `, sStart: ` ${q.phrase}%`, sWord: `% ${q.phrase}%` };
  const all = (col) => q.groups.map((alts, i) => `(${alts.map((p, j) => {
    params[`s${i}_${j}`] = p;
    return `${col} LIKE @s${i}_${j}`;
  }).join(' OR ')})`).join(' AND ');
  return {
    params,
    ids: `SELECT rowid FROM series_search WHERE ${all('body')}`,
    rank: (id) => `(SELECT CASE WHEN ss.title = @sExact THEN 0 WHEN ss.title LIKE @sStart THEN 1
        WHEN ss.title LIKE @sWord THEN 2 WHEN ${all('ss.title')} THEN 3 ELSE 4 END
      FROM series_search ss WHERE ss.rowid = ${id})`,
  };
}
