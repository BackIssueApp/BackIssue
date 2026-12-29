import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveSeriesDir } from './paths.js';
import { moveToFreeName } from './claims.js';
import config from './config.js';
import { findComicFiles, COMIC_RE } from './scanner.js';
import { readArchiveInfo, verifyArchive, sidecarPath } from './archive.js';
import { upsertLibraryFile, getLibraryFile, pruneLibraryFiles, librarySnapshot, libraryStats, linkLibraryFile, deleteLibraryFile } from './db.js';
import { poolWithResource } from './pool.js';
import { linkFile, issueForFile } from './collection.js';
import { linkFilesToCv, relinkMatchedSeries } from './cvmatch.js';
import { copiesReplacedBy, supersededFiles, duplicateSets, saysAnotherBook } from './copies.js';

// After a fresh download lands for an issue, remove any OTHER file in the series
// that represents the SAME issue — a re-download replaces the old copy (incl. a
// stale/corrupt .cbr the new .cbz supersedes). Matches by CV issue id and by
// normalized issue number, so it also catches files that were never CV-linked.
// Never on a broken download (the old copy is the only good one), never a file
// linked to a DIFFERENT issue, and never one that says it is something else
// (see copies.js).
async function supersedeOldFiles(db, newPath, seriesId, known) {
  const row = getLibraryFile(db, newPath);
  if (!row || seriesId == null || !row.valid) return 0;
  let removed = 0;
  for (const f of copiesReplacedBy(db, row, seriesId, { known })) if (await deleteCopy(db, f.path, newPath)) removed++;
  return removed;
}

// Delete one file and its index row. A file that could not be deleted (in use,
// no permission) is still there, so its row stays too. `heir`: the file that
// takes its place. It takes over the metadata file when it has none of its own;
// otherwise the old one stays as .xml.old, as it may have been edited by hand.
async function deleteCopy(db, p, heir = null) {
  try { await fs.unlink(p); } catch (e) {
    if (e?.code !== 'ENOENT') { console.warn(`could not remove old copy ${p}: ${e?.message || e}`); return false; }
  }
  deleteLibraryFile(db, p);
  // Its metadata file goes too, unless another copy with the same name uses it.
  const side = sidecarPath(p);
  if (side === p || await othersNamed(p)) return true;
  const xml = await fs.readFile(side, 'utf8').catch(() => '');
  if (!/<ComicInfo[\s>]/i.test(xml)) return true;
  if (!heir) { await fs.rm(side, { force: true }).catch(() => {}); return true; }
  const to = sidecarPath(heir);
  try {
    if (await onDisk(to) && await fs.readFile(to, 'utf8') === xml) { await fs.rm(side, { force: true }); return true; }
    // One that has metadata beside it, or shares its name with another comic
    // that would read it as well, can't take it over.
    if (to === heir || await onDisk(to) || await othersNamed(heir)) { await keepSpare(side); return true; }
    await moveToFreeName(side, to);
    const ci = (await readArchiveInfo(heir)).comicInfo || {};
    db.prepare('UPDATE library_files SET has_metadata=1, ci_series=?, ci_number=?, ci_volume=?, ci_title=? WHERE path=?')
      .run(ci.series || null, ci.number || null, ci.volume || null, ci.title || null, heir);
  } catch (e) { console.warn(`could not keep the metadata file ${side}: ${e?.message || e}`); }
  return true;
}
// Is there another comic beside `p` with the same name but for the extension?
async function othersNamed(p) {
  const stem = (f) => path.basename(f, path.extname(f)).toLowerCase();
  const names = await fs.readdir(path.dirname(p)).catch(() => null);
  return !names || names.some((n) => n !== path.basename(p) && /\.(cbz|cbr|pdf|zip|rar|epub)$/i.test(n) && stem(n) === stem(p));
}
async function keepSpare(side) {
  for (let n = 1; ; n++) {
    try { return await moveToFreeName(side, `${side}.old${n > 1 ? n : ''}`); }
    catch (e) { if (e?.code !== 'EEXIST' || n > 99) throw e; }
  }
}
// A file that can't be opened and was written a moment ago may still be in the
// making, or be mended by the next read: without its date it is read again.
const keepLooking = (info, mtime) => !info.ok && Date.now() - mtime < 120_000;
const onDisk = (p) => fs.stat(p).then((st) => st.isFile(), () => false);

// One-shot cleanup: delete invalid files that are already superseded by a valid
// copy of the same ComicVine issue (e.g. an old corrupt .cbr left beside a good
// re-downloaded .cbz). Removes them from disk + index. Returns how many.
export async function removeSupersededFiles(db, seriesId) {
  let removed = 0;
  for (const { file, keepers } of supersededFiles(db, seriesId)) {
    let kept = null;
    for (const k of keepers) if (await onDisk(k.path)) { kept = k.path; break; }
    if (kept && await deleteCopy(db, file.path, kept)) removed++;
  }
  return removed;
}

// Extra VALID copies of the same ComicVine issue — two good downloads, a scan
// beside a digital release, a re-grab that superseded nothing. Keeps the best
// copy (tagged first, then the most pages, then the largest, then the newest)
// and removes the rest from disk and the index, sidecars included. `dryRun`
// only reports what would go. Returns the kept and removed file names so the
// caller can show or log exactly what happened.
export async function removeExtraCopies(db, seriesId, { dryRun = false } = {}) {
  // A ".backup" / "(1)" / "copy" name marks a file some tool duplicated; when
  // copies are otherwise equal the cleanly named one is the one to keep.
  const messy = (f) => (/\.backup\b|\(\d+\)\.[a-z]+$|\bcopy\b/i.test(f.name) ? 1 : 0);
  const best = (a, b) => ((b.has_metadata ? 1 : 0) - (a.has_metadata ? 1 : 0))
    || (messy(a) - messy(b))
    || ((b.page_count ?? -1) - (a.page_count ?? -1))
    || ((b.size ?? 0) - (a.size ?? 0))
    || ((b.mtime ?? 0) - (a.mtime ?? 0));
  const kept = [], removed = [];
  for (const set of duplicateSets(db, seriesId)) {
    // The index can be behind the disk: never count a vanished file as the copy
    // that is kept.
    const copies = [];
    for (const f of set) if (await onDisk(f.path)) copies.push(f);
    if (copies.length < 2) continue;
    copies.sort(best);
    kept.push(copies[0].name);
    for (const extra of copies.slice(1)) {
      if (!dryRun) {
        if (!await deleteCopy(db, extra.path)) continue;
      }
      removed.push(extra.name);
    }
  }
  return { removed: removed.length, kept, deleted: removed };
}

// A folder the walk could not read (a share hiccup, EIO, a permission blip)
// says nothing about its files: count every indexed file under it as seen so
// the prune keeps them, rather than dropping the subtree and re-wanting it.
// Windows does not care how a folder's letters are cased.
const UNDER = process.platform === 'win32' ? 'lower(substr(path, 1, length(@p))) = lower(@p)' : 'substr(path, 1, length(@p)) = @p';
function keepUnreadable(db, seen, dirs = []) {
  if (!dirs.length) return;
  const under = db.prepare(`SELECT path FROM library_files WHERE ${UNDER}`);
  for (const d of dirs) {
    const prefix = path.join(d, path.sep); // spelled as the walk spells its files
    for (const r of under.all({ p: prefix })) seen.add(r.path);
  }
  console.warn(`Library scan: could not read ${dirs.length} folder(s), their files were kept: ${dirs.slice(0, 5).join(', ')}${dirs.length > 5 ? ', …' : ''}`);
}

function comicsUnder(db, dir) {
  const prefix = path.join(dir, path.sep);
  return db.prepare(`SELECT name FROM library_files WHERE ${UNDER}`).all({ p: prefix }).some((r) => COMIC_RE.test(r.name));
}

// Walk the library, read each new/changed file's metadata + health into
// library_files, skip unchanged files (mtime+size), and prune deleted ones.
// `collect` (optional): accumulate seen paths there and SKIP pruning — the
// multi-root caller prunes once at the end, so scanning root A can never delete
// root B's rows, and an unreachable root can never wipe the index.
export async function indexLibrary({ db, dir, deep = false, onProgress = () => {}, collect = null }) {
  // An unreachable folder (share down, bad path) must not read as "everything
  // was deleted" — report it instead of scanning an empty listing.
  const dirOk = await fs.stat(dir).then((s) => s.isDirectory()).catch(() => false);
  if (!dirOk) return { total: 0, error: `folder not found: ${dir}` };
  const since = librarySnapshot(db);
  const files = await findComicFiles(dir);
  // A folder that held comics and now holds none at all is far more often a
  // drive that did not mount than a library someone emptied.
  if (!files.length && comicsUnder(db, dir)) {
    return { total: 0, error: `no comics found where there were some before, is the drive mounted: ${dir}` };
  }
  const seen = collect ?? new Set();
  const memo = new Map(); // series/issue lookups shared by this scan's files
  const touched = new Set(); // series whose files this scan added, changed or linked
  keepUnreadable(db, seen, files.failedDirs);
  let done = 0;
  await poolWithResource(
    files, config.libraryConcurrency || 8,
    () => null,
    async (f) => {
      seen.add(f.path);
      let st;
      try { st = await fs.stat(f.path); } catch { onProgress({ done: ++done, total: files.length, read: 0 }); return; }
      const mtime = Math.floor(st.mtimeMs);
      const size = st.size;
      const existing = getLibraryFile(db, f.path);
      // A comic archive recorded as valid with no pages was indexed before
      // page-less archives were flagged: read it again rather than trust it.
      const stalePageless = existing && existing.valid === 1 && existing.page_count === 0 && /\.(cbz|cbr)$/i.test(f.path);
      if (existing && !stalePageless && existing.mtime === mtime && existing.size === size && (!deep || existing.verified)) {
        // Unchanged on disk — skip the re-read, but re-link if it isn't linked yet
        // (e.g. files indexed before linking existed). Uses the stored metadata, no I/O.
        if (existing.series_id == null) {
          const link = linkFile(db, {
            path: existing.path, dir: existing.dir, name: existing.name,
            ci_series: existing.ci_series, ci_volume: existing.ci_volume,
            ci_number: existing.ci_number, has_metadata: existing.has_metadata,
          }, memo);
          linkLibraryFile(db, existing.path, link.seriesId, link.issueId);
          if (link.seriesId) touched.add(link.seriesId);
        }
        onProgress({ done: ++done, total: files.length, read: 0 });
        return;
      }
      const info = await readArchiveInfo(f.path);
      let valid = info.ok ? 1 : 0;
      let error = info.error || null;
      let verified = 0;
      if (deep && info.ok) {
        const v = await verifyArchive(f.path);
        valid = v.ok ? 1 : 0;
        if (!v.ok) error = v.error;
        verified = 1;
      }
      const ci = info.comicInfo || {};
      upsertLibraryFile(db, {
        path: f.path, dir: f.dir, name: f.name, size, mtime: keepLooking(info, mtime) ? 0 : mtime,
        page_count: info.pageCount ?? null, has_metadata: info.hasComicInfo ? 1 : 0,
        ci_series: ci.series || null, ci_number: ci.number || null, ci_volume: ci.volume || null, ci_title: ci.title || null,
        valid, error, verified,
      });
      // Only attribute files that aren't linked yet. A re-scan must NOT reassign
      // a file that already belongs to a series — the fuzzy matcher can pick a
      // different same-named series (e.g. an unmatched catalog row whose title
      // carries the year), silently moving owned files off their series. Files
      // that already have a series keep it (upsertLibraryFile preserves it);
      // this mirrors the unchanged-file path above.
      if (existing?.series_id == null) {
        const link = linkFile(db, { path: f.path, dir: f.dir, name: f.name, ci_series: ci.series, ci_volume: ci.volume, ci_number: ci.number, has_metadata: info.hasComicInfo ? 1 : 0 }, memo);
        linkLibraryFile(db, f.path, link.seriesId, link.issueId);
        if (link.seriesId) touched.add(link.seriesId);
      } else {
        touched.add(existing.series_id); // its number/metadata may have changed
      }
      onProgress({ done: ++done, total: files.length, read: 1 });
    },
    () => {},
  );
  if (!collect) pruneLibraryFiles(db, seen, COMIC_RE, since); // multi-root callers prune once, at the end; comic files only — other indexers own their own rows
  // Now that files are attributed to series (above), link them to CV issues for
  // the matched series this scan touched so the collection's owned/missing rolls
  // up against ComicVine. Pure DB, no I/O. (Boot and the relink tool cover all.)
  await relinkMatchedSeries(db, { seriesIds: touched });
  return libraryStats(db);
}

// Index a single comic's folder and attribute every file in it to that comic
// (the folder IS its location), then link to CV issues. Incremental — unchanged
// files aren't re-read. This is the per-volume replacement for a global index.
export async function indexFolderForSeries({ db, dir, seriesId, cvId = null, deep = false, onProgress = () => {} }) {
  // An unreachable folder (share down, bad path) must not wipe the index —
  // report it instead of treating it as "everything was deleted".
  const dirOk = await fs.stat(dir).then((s) => s.isDirectory()).catch(() => false);
  if (!dirOk) return { total: 0, error: `folder not found: ${dir}` };
  // Another series that has its own folder further down keeps what is in it.
  const inside = (p, d) => p.length > d.length && p.startsWith(d) && /[\\/]/.test(p[d.length]);
  const tidy = (p) => { const q = path.resolve(p); return process.platform === 'win32' ? q.toLowerCase() : q; };
  const slash = (s) => `rtrim(replace(${s}, '\\', '/'), '/')`;
  const near = db.prepare(`SELECT id, path FROM series WHERE path IS NOT NULL AND id != @id
    AND lower(substr(${slash('path')}, 1, length(${slash('@dir')}))) = lower(${slash('@dir')})`).all({ id: seriesId, dir });
  // The same for one that never had its folder set but is yours, matched or followed: its files say where it is.
  const settled = db.prepare(`SELECT DISTINCT s.* FROM library_files f JOIN series s ON s.id = f.series_id
    WHERE f.path > @from AND f.path < @to AND s.path IS NULL AND (s.followed = 1 OR s.cv_id IS NOT NULL) AND s.id != @id`)
    .all({ id: seriesId, from: path.join(dir, path.sep), to: path.join(dir, path.sep).slice(0, -1) + String.fromCharCode(path.sep.charCodeAt(0) + 1) });
  const homes = [...near, ...settled.map((s) => ({ id: s.id, path: resolveSeriesDir(db, s) }))];
  const others = homes.map((r) => tidy(r.path)).filter((p) => inside(p, tidy(dir)));
  // One that shares this very folder keeps the files it has.
  const sharing = new Set(homes.filter((r) => tidy(r.path) === tidy(dir)).map((r) => r.id));
  // What lies in some other folder further down stays with the series it is on record for.
  const theirs = new Set(settled.map((s) => s.id)), here = tidy(dir);
  const files = (await findComicFiles(dir)).filter((f) => !others.some((o) => inside(tidy(f.path), o))
    && !(theirs.size && tidy(path.dirname(f.path)) !== here && theirs.has(getLibraryFile(db, f.path)?.series_id))
    && !(sharing.size && sharing.has(getLibraryFile(db, f.path)?.series_id)));
  const memo = new Map();
  let done = 0;
  await poolWithResource(
    files, config.libraryConcurrency || 8,
    () => null,
    async (f) => {
      let st;
      try { st = await fs.stat(f.path); } catch { onProgress({ done: ++done, total: files.length }); return; }
      const mtime = Math.floor(st.mtimeMs), size = st.size;
      const existing = getLibraryFile(db, f.path);
      if (!(existing && existing.mtime === mtime && existing.size === size && (!deep || existing.verified))) {
        const info = await readArchiveInfo(f.path);
        let valid = info.ok ? 1 : 0, error = info.error || null, verified = 0;
        if (deep && info.ok) { const v = await verifyArchive(f.path); valid = v.ok ? 1 : 0; if (!v.ok) error = v.error; verified = 1; }
        const ci = info.comicInfo || {};
        upsertLibraryFile(db, {
          path: f.path, dir: f.dir, name: f.name, size, mtime: keepLooking(info, mtime) ? 0 : mtime,
          page_count: info.pageCount ?? null, has_metadata: info.hasComicInfo ? 1 : 0,
          ci_series: ci.series || null, ci_number: ci.number || null, ci_volume: ci.volume || null, ci_title: ci.title || null,
          valid, error, verified,
        });
      }
      // Force attribution to THIS comic (the folder is its location) and match
      // the file to one of its issues by number (owned still rolls up via CV).
      const row = getLibraryFile(db, f.path);
      linkLibraryFile(db, f.path, seriesId, issueForFile(db, seriesId, row, memo));
      onProgress({ done: ++done, total: files.length });
    },
    () => {},
  );
  if (cvId) linkFilesToCv(db, seriesId, cvId);
  // Prune index rows for this comic's files that are gone from disk (deleted or
  // moved) — otherwise a removed file still counts as owned. If a vanished file
  // backed a 'done' source issue, reset it so the issue is downloadable again.
  const seen = new Set(files.map((f) => f.path));
  let pruned = 0;
  for (const row of db.prepare('SELECT path, issue_id FROM library_files WHERE series_id=?').all(seriesId)) {
    if (seen.has(row.path)) continue;
    // Only a clear "not there": a disk or network error says nothing.
    const gone = await fs.stat(row.path).then(() => false, (e) => e?.code === 'ENOENT' || e?.code === 'ENOTDIR');
    if (!gone) continue; // lives outside the scanned folder and still exists
    db.prepare('DELETE FROM library_files WHERE path=?').run(row.path);
    if (row.issue_id != null) {
      db.prepare("UPDATE issues SET status='pending', file_path=NULL WHERE id=? AND status='done'").run(row.issue_id);
    }
    pruned++;
  }
  return { total: files.length, pruned };
}

// Index one freshly downloaded/tagged file and link it to its comic and CV
// issue, so it counts as owned immediately — no manual folder scan needed.
// `cvIssueId` (when the caller knows exactly which CV issue this file IS) beats
// the number-based relink — a release's embedded ComicInfo can carry a wrong
// number, and the identity we imported it as is authoritative.
// `original` is the metadata the download carried before it was tagged as that
// issue: when it names another book, the older copy is kept.
// Returns whether the file was opened, found good and beyond doubt. If not, it is
// no reason to delete anything, here or in the download client.
export async function indexDownloadedFile(db, { path: p, seriesId, issueId = null, cvId = null, cvIssueId = null, original = null }) {
  let st;
  try { st = await fs.stat(p); } catch { return false; }
  const info = await readArchiveInfo(p);
  const ci = info.comicInfo || {};
  // In doubt until everything below has been looked at, so an error or a crash
  // half way never leaves it trusted.
  db.transaction(() => {
    upsertLibraryFile(db, {
      path: p, dir: p.replace(/[\\/][^\\/]+$/, ''), name: p.replace(/^.*[\\/]/, ''),
      size: st.size, mtime: Math.floor(st.mtimeMs),
      page_count: info.pageCount ?? null, has_metadata: info.hasComicInfo ? 1 : 0,
      ci_series: ci.series || null, ci_number: ci.number || null, ci_volume: ci.volume || null, ci_title: ci.title || null,
      valid: info.ok ? 1 : 0, error: info.error || null, verified: 0,
    });
    db.prepare('UPDATE library_files SET doubtful=1 WHERE path=?').run(p);
  })();
  linkLibraryFile(db, p, seriesId, issueId);
  if (cvId) linkFilesToCv(db, seriesId, cvId);
  if (cvIssueId) db.prepare('UPDATE library_files SET cv_issue_id=? WHERE path=?').run(cvIssueId, p);
  // Too large to look inside: it may be damaged, so it stays in doubt and never
  // counts as the good copy that lets another one go.
  if (!info.ok || info.oversized) return false;
  // Replace any prior copy of this issue (a re-download supersedes the old file).
  const doubtful = info.unsure || !!original && seriesId != null && [original, ...(original.also || [])].some((o) => saysAnotherBook(db, getLibraryFile(db, p), seriesId, o));
  if (!doubtful) db.prepare('UPDATE library_files SET doubtful=0 WHERE path=?').run(p);
  else {
    console.warn(`${p}: ${info.unsure ? 'its pages can not be counted' : original.unreadable ? 'the download is damaged or its metadata can not be read' : `the download's own metadata names another book (${original.series || '?'} #${original.number || original.volume || '?'})`}, older copies were kept`);
    return false;
  }
  await supersedeOldFiles(db, p, seriesId, cvIssueId != null);
  return true;
}

// One-time cleanup for libraries indexed under the old global model: attribute
// any orphaned files to their catalog series, CV-link matched series, then prune
// files that don't belong to a tracked comic (followed or ComicVine-matched).
// Series that just gained files are CV-linked here; the relink of every
// matched series is left to the caller (relinkMatchedSeries), which yields so
// boot isn't frozen behind it.
export function reconcileLibrary(db) {
  let attributed = 0;
  const memo = new Map();
  const gained = new Set();
  for (const f of db.prepare('SELECT * FROM library_files WHERE series_id IS NULL').all()) {
    const link = linkFile(db, f, memo);
    if (link.seriesId) { linkLibraryFile(db, f.path, link.seriesId, link.issueId); attributed++; gained.add(link.seriesId); }
  }
  for (const s of db.prepare('SELECT id, cv_id FROM series WHERE cv_id IS NOT NULL').all()) {
    if (!gained.has(s.id)) continue;
    try { linkFilesToCv(db, s.id, s.cv_id); } catch { /* skip */ }
  }
  // Members of an explicit library are tracked by definition (libraries own
  // their contents — incl. plugin types whose series never carry a CV id).
  const pruned = db.prepare(
    'DELETE FROM library_files WHERE series_id IS NULL OR series_id IN (SELECT id FROM series WHERE followed=0 AND cv_id IS NULL AND library_id IS NULL)'
  ).run().changes;
  return { attributed, pruned };
}
