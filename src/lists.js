// Reading lists: per-user ordered runs of ComicVine issues — hand-built or
// imported from a ComicVine story arc. Cross-series by design (that's the
// point: "read Infinity Gauntlet in order across six volumes"). Items
// reference cv_issues rows; arc import inserts stub rows for issues we've
// never cached, without ever clobbering existing cached data.

export function initListTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reading_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL,
      arc_cv_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    );
    CREATE TABLE IF NOT EXISTS reading_list_items (
      list_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      cv_issue_id INTEGER NOT NULL,
      PRIMARY KEY (list_id, cv_issue_id)
    );
    CREATE INDEX IF NOT EXISTS idx_rli_list ON reading_list_items(list_id, position);
  `);
  // Shared lists: a public list is readable by every user (its owner still
  // owns every edit). Gated on the lists.share permission at the route.
  const cols = db.prepare('PRAGMA table_info(reading_lists)').all().map((c) => c.name);
  if (!cols.includes('public')) db.exec('ALTER TABLE reading_lists ADD COLUMN public INTEGER NOT NULL DEFAULT 0');
  // Where an imported list came from (a CBL file, or its path in the community
  // catalog) — shown as provenance, and lets the UI tell CBL lists apart.
  if (!cols.includes('source')) db.exec('ALTER TABLE reading_lists ADD COLUMN source TEXT');
}

const owned = (db, listId) => db.prepare(`
  SELECT COUNT(*) n FROM reading_list_items li
   WHERE li.list_id = ? AND EXISTS
     (SELECT 1 FROM library_files lf WHERE lf.cv_issue_id = li.cv_issue_id AND lf.valid = 1)`).get(listId).n;

/** The first few covers in list order — enough for the index's cover fan, so a
 *  list is recognisable before you open it. Issues we've never cached, and
 *  cached ones with no art, simply don't contribute. */
const firstCovers = (db, listId, n = 3) => db.prepare(`
  SELECT ci.image_url
    FROM reading_list_items li
    JOIN cv_issues ci ON ci.comicvine_id = li.cv_issue_id
   WHERE li.list_id = ? AND ci.image_url IS NOT NULL AND ci.image_url <> ''
   ORDER BY li.position LIMIT ?`).all(listId, n).map((r) => r.image_url);

/** How many distinct volumes a list spans — the "3 series" in a list's
 *  subtitle, and the thing that makes a cross-series run legible at a glance.
 *  Issues we've never cached have no cv_series_id; they simply don't count. */
const seriesCount = (db, listId) => db.prepare(`
  SELECT COUNT(DISTINCT ci.cv_series_id) n
    FROM reading_list_items li
    JOIN cv_issues ci ON ci.comicvine_id = li.cv_issue_id
   WHERE li.list_id = ? AND ci.cv_series_id IS NOT NULL`).get(listId).n;

/** Every list this user may SEE: their own, plus anyone's public lists.
 *  `mine` drives the UI's edit affordances; `owner` names the sharer. */
export function listLists(db, userId) {
  const rows = db.prepare(`
    SELECT id, name, arc_cv_id, source, created_at, public, user_id, (user_id = ?) AS mine
      FROM reading_lists
     WHERE user_id = ? OR public = 1
     ORDER BY mine DESC, created_at DESC`).all(userId, userId);
  return rows.map(({ user_id: ownerId, ...l }) => ({
    ...l,
    public: !!l.public,
    mine: !!l.mine,
    source: l.source || null,
    // Who shared it — best effort, and never a hard dependency on the users
    // schema (lists work standalone; the tests open lists tables alone).
    owner: l.mine ? null : usernameOf(db, ownerId),
    items: db.prepare('SELECT COUNT(*) n FROM reading_list_items WHERE list_id = ?').get(l.id).n,
    owned: owned(db, l.id),
    series_count: seriesCount(db, l.id),
    covers: firstCovers(db, l.id),
  }));
}

// Mutations need OWNERSHIP; reads accept a public list too.
function usernameOf(db, userId) {
  try { return db.prepare('SELECT username FROM users WHERE id = ?').get(userId)?.username || null; }
  catch { return null; }
}

const listRow = (db, userId, id) =>
  db.prepare('SELECT * FROM reading_lists WHERE id = ? AND user_id = ?').get(id, userId);
const readableRow = (db, userId, id) =>
  db.prepare('SELECT * FROM reading_lists WHERE id = ? AND (user_id = ? OR public = 1)').get(id, userId);

/** Full detail: items in order with CV metadata, ownership, and the local
 *  series id when the volume is in the library (enables navigation and
 *  per-series download grouping). */
export function getList(db, userId, id, { includeRestricted = true } = {}) {
  const l = readableRow(db, userId, id);
  if (!l) return null;
  const items = db.prepare(`
    SELECT li.position, li.cv_issue_id,
           ci.issue_number, ci.name AS title, ci.cover_date, ci.image_url,
           ci.cv_series_id, cs.name AS series_title,
           s.id AS series_id,
           EXISTS (SELECT 1 FROM library_files lf WHERE lf.cv_issue_id = li.cv_issue_id AND lf.valid = 1) AS owned,
           EXISTS (SELECT 1 FROM library_files lf WHERE lf.cv_issue_id = li.cv_issue_id AND lf.valid = 0
                   AND NOT EXISTS (SELECT 1 FROM library_files ok WHERE ok.cv_issue_id = li.cv_issue_id AND ok.valid = 1)) AS corrupt
      FROM reading_list_items li
      LEFT JOIN cv_issues ci ON ci.comicvine_id = li.cv_issue_id
      LEFT JOIN cv_series cs ON cs.comicvine_id = ci.cv_series_id
      LEFT JOIN series s ON s.cv_id = ci.cv_series_id
     WHERE li.list_id = ? ORDER BY li.position`).all(id);
  // A shared list must not become a way to see mature content you can't
  // otherwise see: drop restricted items for roles without the permission.
  const visible = includeRestricted ? items : items.filter((it) => !isRestrictedItem(db, it));
  return {
    id: l.id, name: l.name, arc_cv_id: l.arc_cv_id, source: l.source || null, created_at: l.created_at,
    public: !!l.public, mine: l.user_id === userId, items: visible,
  };
}

/** Is this list item's series flagged restricted? (series row first, then the
 *  CV series it belongs to — a list can hold issues we don't own yet.) */
function isRestrictedItem(db, item) {
  if (item.series_id) {
    const r = db.prepare('SELECT restricted FROM series WHERE id = ?').get(item.series_id);
    if (r) return !!r.restricted;
  }
  if (item.cv_series_id) {
    const r = db.prepare('SELECT restricted FROM series WHERE cv_id = ?').get(item.cv_series_id);
    if (r) return !!r.restricted;
  }
  return false;
}

/** Publish or unpublish a list. Owner-only; the ROUTE additionally gates
 *  publishing on the lists.share permission. */
export function setListPublic(db, userId, id, isPublic) {
  if (!listRow(db, userId, id)) throw new Error('no such list');
  db.prepare('UPDATE reading_lists SET public = ? WHERE id = ?').run(isPublic ? 1 : 0, id);
  return !!isPublic;
}

export function createList(db, userId, name) {
  const n = String(name || '').trim();
  if (!n) throw new Error('the list needs a name');
  if (n.length > 120) throw new Error('list name is too long');
  const r = db.prepare('INSERT INTO reading_lists (user_id, name) VALUES (?, ?)').run(userId, n);
  return r.lastInsertRowid;
}

export function renameList(db, userId, id, name) {
  if (!listRow(db, userId, id)) throw new Error('no such list');
  const n = String(name || '').trim();
  if (!n) throw new Error('the list needs a name');
  db.prepare('UPDATE reading_lists SET name = ? WHERE id = ?').run(n, id);
}

export function deleteList(db, userId, id) {
  if (!listRow(db, userId, id)) throw new Error('no such list');
  db.prepare('DELETE FROM reading_list_items WHERE list_id = ?').run(id);
  db.prepare('DELETE FROM reading_lists WHERE id = ?').run(id);
}

/** A deleted account's lists: the shared ones go to `heirId`, so they stay
 *  available and someone can edit or withdraw them; the private ones go. */
export function handOverLists(db, userId, heirId) {
  db.transaction(() => {
    if (heirId) db.prepare('UPDATE reading_lists SET user_id = ? WHERE user_id = ? AND public = 1').run(heirId, userId);
    db.prepare('DELETE FROM reading_list_items WHERE list_id IN (SELECT id FROM reading_lists WHERE user_id = ?)').run(userId);
    db.prepare('DELETE FROM reading_lists WHERE user_id = ?').run(userId);
  })();
}

/** Shared lists left without an owner by an earlier version go to `heirId`. */
export function adoptOwnerlessLists(db, heirId) {
  db.prepare('UPDATE reading_lists SET user_id = ? WHERE public = 1 AND user_id != 0 AND user_id NOT IN (SELECT id FROM users)').run(heirId);
}

/** Append issues (dupes silently skipped, order of the given ids kept). */
export function addItems(db, userId, id, cvIssueIds) {
  if (!listRow(db, userId, id)) throw new Error('no such list');
  const ids = (cvIssueIds || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) return 0;
  let pos = db.prepare('SELECT COALESCE(MAX(position),0) p FROM reading_list_items WHERE list_id = ?').get(id).p;
  const ins = db.prepare('INSERT OR IGNORE INTO reading_list_items (list_id, position, cv_issue_id) VALUES (?, ?, ?)');
  let added = 0;
  const tx = db.transaction(() => { for (const cv of ids) added += ins.run(id, ++pos, cv).changes; });
  tx();
  return added;
}

/** Append whole series to a list: every ComicVine issue of each, in the order
 *  the caller listed the series and by issue number within each. That is how a
 *  run gets built out of volumes — a title that ComicVine splits across four
 *  volumes is four picks here rather than four trips through a series page.
 *  A series with no ComicVine match has no issues to name, so it is counted as
 *  skipped rather than silently contributing nothing. */
export function addSeries(db, userId, id, seriesIds) {
  if (!listRow(db, userId, id)) throw new Error('no such list');
  const ids = (seriesIds || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) return { added: 0, series: 0, skipped: 0 };
  const cvOf = db.prepare('SELECT cv_id FROM series WHERE id = ?');
  const issuesOf = db.prepare(
    'SELECT comicvine_id FROM cv_issues WHERE cv_series_id = ? ORDER BY CAST(issue_number AS REAL), issue_number',
  );
  const cvIssueIds = [];
  let skipped = 0;
  for (const sid of ids) {
    const cv = cvOf.get(sid)?.cv_id;
    const rows = cv ? issuesOf.all(cv) : [];
    if (!rows.length) { skipped++; continue; }
    for (const r of rows) cvIssueIds.push(r.comicvine_id);
  }
  return { added: addItems(db, userId, id, cvIssueIds), series: ids.length - skipped, skipped };
}

export function removeItem(db, userId, id, cvIssueId) {
  if (!listRow(db, userId, id)) throw new Error('no such list');
  db.prepare('DELETE FROM reading_list_items WHERE list_id = ? AND cv_issue_id = ?').run(id, Number(cvIssueId));
}

/** Reorder to exactly `orderedIds` (must be a permutation of the current
 *  items — anything missing/extra is rejected so a stale client can't
 *  silently drop issues). */
export function reorderList(db, userId, id, orderedIds) {
  if (!listRow(db, userId, id)) throw new Error('no such list');
  const current = db.prepare('SELECT cv_issue_id FROM reading_list_items WHERE list_id = ?').all(id).map((r) => r.cv_issue_id);
  const next = (orderedIds || []).map(Number);
  if (current.length !== next.length || new Set(next).size !== next.length
      || !current.every((c) => next.includes(c))) {
    throw new Error('reorder must include every item exactly once');
  }
  const up = db.prepare('UPDATE reading_list_items SET position = ? WHERE list_id = ? AND cv_issue_id = ?');
  db.transaction(() => { next.forEach((cv, i) => up.run(i + 1, id, cv)); })();
}

// ---- ComicVine story-arc import --------------------------------------------
// Arc data comes from the official CV API (a CloneVine mirror only speaks
// volumes/issues). Two calls: the arc's issue stubs, then one issues-list
// hydration per 100 ids. Issues are ordered by cover date (CV's arc stub
// order is by id — useless as reading order), stub rows are inserted for
// anything not already cached, and the result becomes a normal list.
/** A CBL reading list becomes a list in the FILE's order — a curated reading
 *  order is the point (tie-ins interleaved with the main event), so unlike an
 *  arc import nothing is re-sorted. `issues` are CV issue objects (as from
 *  issuesByIds); stub cv_series/cv_issues rows are seeded like the arc path. */
export function importCblAsList(db, userId, name, issues, source = null) {
  const insSeries = db.prepare(
    "INSERT OR IGNORE INTO cv_series (comicvine_id, name, cached_at) VALUES (?, ?, datetime('now'))");
  const insIssue = db.prepare(`
    INSERT OR IGNORE INTO cv_issues (comicvine_id, cv_series_id, issue_number, name, cover_date, image_url, cached_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`);
  return db.transaction(() => {
    for (const i of issues) {
      if (i.volume?.id) insSeries.run(i.volume.id, i.volume.name || null);
      insIssue.run(i.id, i.volume?.id || 0, i.issue_number ?? null, i.name ?? null, i.cover_date ?? null, i.image_url ?? null);
    }
    const lid = db.prepare('INSERT INTO reading_lists (user_id, name, source) VALUES (?, ?, ?)')
      .run(userId, String(name || 'Reading list').slice(0, 120), source ? String(source).slice(0, 300) : 'cbl').lastInsertRowid;
    const ins = db.prepare('INSERT OR IGNORE INTO reading_list_items (list_id, position, cv_issue_id) VALUES (?, ?, ?)');
    let pos = 0;
    for (const i of issues) ins.run(lid, ++pos, i.id); // duplicates in the file collapse (PK), order kept
    return lid;
  })();
}

/** Preview a parsed CBL: its books in file order with an `owned` flag from
 *  the library — nothing is imported and ComicVine is never called (so no
 *  titles or covers yet; those come with the import's id hydration). */
export function previewCbl(db, parsed, { name = null, max = 3000 } = {}) {
  const books = parsed.books.slice(0, max);
  const q = db.prepare('SELECT 1 FROM library_files WHERE valid = 1 AND cv_issue_id = ? LIMIT 1');
  const ownedIds = new Set();
  for (const id of new Set(books.map((b) => b.cvIssue).filter(Boolean))) if (q.get(id)) ownedIds.add(id);
  const rows = books.map((b, i) => ({
    n: i + 1, series: b.series, number: b.number, volume: b.volume,
    hasId: !!b.cvIssue, owned: !!(b.cvIssue && ownedIds.has(b.cvIssue)),
  }));
  return {
    name: name || parsed.name || 'Reading list',
    total: parsed.books.length,
    withIds: rows.filter((r) => r.hasId).length,
    owned: rows.filter((r) => r.owned).length,
    truncated: Math.max(0, parsed.books.length - rows.length),
    books: rows,
  };
}

export function importArcAsList(db, userId, arc, issues) {
  const sorted = [...issues].sort((a, b) => {
    const ad = a.cover_date || '9999', bd = b.cover_date || '9999';
    if (ad !== bd) return ad < bd ? -1 : 1;
    const an = parseFloat(a.issue_number), bn = parseFloat(b.issue_number);
    if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) return an - bn;
    return (a.id || 0) - (b.id || 0);
  });
  const insSeries = db.prepare(
    'INSERT OR IGNORE INTO cv_series (comicvine_id, name, cached_at) VALUES (?, ?, datetime(\'now\'))');
  const insIssue = db.prepare(`
    INSERT OR IGNORE INTO cv_issues (comicvine_id, cv_series_id, issue_number, name, cover_date, image_url, cached_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`);
  const listId = db.transaction(() => {
    for (const i of sorted) {
      if (i.volume?.id) insSeries.run(i.volume.id, i.volume.name || null);
      insIssue.run(i.id, i.volume?.id || 0, i.issue_number ?? null, i.name ?? null,
        i.cover_date ?? null, i.image_url ?? null);
    }
    const lid = db.prepare('INSERT INTO reading_lists (user_id, name, arc_cv_id) VALUES (?, ?, ?)')
      .run(userId, String(arc.name || 'Story arc').slice(0, 120), arc.id).lastInsertRowid;
    const ins = db.prepare('INSERT OR IGNORE INTO reading_list_items (list_id, position, cv_issue_id) VALUES (?, ?, ?)');
    sorted.forEach((i, idx) => ins.run(lid, idx + 1, i.id));
    return lid;
  })();
  return listId;
}
