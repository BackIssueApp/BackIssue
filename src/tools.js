// Library-wide maintenance operations, each iterating files/series and reporting
// progress. Used by the Tools page. Pure orchestration over existing helpers.
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import config from './config.js';
import { poolWithResource } from './pool.js';
import { convertCbrToCbz, verifyArchive, readArchiveInfo, sniffFormat, repackRarAsZip, sidecarPath, unwrapNestedArchive, holdsPagesOf } from './archive.js';
import { removeSupersededFiles, removeExtraCopies, indexLibrary } from './library.js';
import { walkFiles } from './sources/usenet.js';
import { pruneLibraryFiles, librarySnapshot, SELF_DESCRIBED_TYPES, ensureCvIssueRow } from './db.js';
import { libraryStats } from './db.js';
import { linkFilesToCv, refreshCvVolume, relinkMatchedSeries } from './cvmatch.js';
import { tagFileFromCv } from './metatagger.js';
import { fileStemFromPattern } from './naming.js';
import { deleteLibraryFile, moveLibraryFile, getFileIssueOverride } from './db.js';
import { COMIC_RE } from './scanner.js';
import { logWarn } from './logstore.js';

// Run fn over items with bounded concurrency, so per-file network I/O overlaps.
const eachFile = (items, fn) => poolWithResource(items, config.toolsConcurrency || 4, () => null, (item) => fn(item));

// Write ComicVine ComicInfo.xml into every owned, CV-linked file that lacks it
// (converting .cbr → .cbz first, which tagFileFromCv handles).
export async function tagAllUntagged(db, client, onProgress = () => {}) {
  // Every untagged file whose series is matched to ComicVine — including ones not
  // yet linked to a specific CV issue (so they're counted, not silently skipped).
  const files = db.prepare(`SELECT lf.path FROM library_files lf JOIN series s ON s.id=lf.series_id
    WHERE lf.valid=1 AND lf.has_metadata=0 AND s.cv_id IS NOT NULL`).all().map((r) => r.path);

  // Some untagged files aren't linked to a CV issue because their number isn't in
  // the cached CV issue list (a just-released issue, or a stale cache). Refresh each
  // affected volume once — refreshCvVolume re-pulls issues and re-links files by
  // number — so those become taggable. Bounded to the distinct series involved.
  const unlinkedSeries = db.prepare(`SELECT DISTINCT lf.series_id sid FROM library_files lf JOIN series s ON s.id=lf.series_id
    WHERE lf.valid=1 AND lf.has_metadata=0 AND s.cv_id IS NOT NULL AND lf.cv_issue_id IS NULL`).all().map((r) => r.sid);
  for (const sid of unlinkedSeries) {
    try { await refreshCvVolume(db, client, sid); }
    catch (e) { if (e?.rateLimited) break; /* other volumes: skip and carry on */ }
  }

  let done = 0, tagged = 0, problems = 0, rateLimited = 0, stopped = false;
  await eachFile(files, async (p) => {
    // Once ComicVine rate-limits us, every key is spent for the window — further
    // detail calls just fail slowly. Halt: leave the rest untagged (has_metadata
    // stays 0) so a later run finishes them, rather than writing partial tags.
    if (stopped) { rateLimited++; onProgress({ done: ++done, total: files.length, message: 'rate limited — run again later' }); return; }
    try {
      (await tagFileFromCv(db, client, p)).outcome === 'tagged' ? tagged++ : problems++;
    } catch (e) {
      if (e?.rateLimited) { stopped = true; rateLimited++; }
      else problems++;
    }
    onProgress({ done: ++done, total: files.length, message: `${tagged} tagged` });
  });
  if (rateLimited) logWarn(`Tagging hit the ComicVine rate limit — ${rateLimited} file(s) left untagged; run "Tag all untagged files" again later to finish.`, 'tag');
  return { total: files.length, tagged, problems, ...(rateLimited ? { rateLimited } : {}) };
}

// What tells whether a path still holds the same file; null for a link, which
// may lead to the very file it is compared with.
async function whichFile(p) {
  const st = await fs.lstat(p, { bigint: true });
  return st.isFile() ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` : null;
}

// Convert every valid .cbr in the library to .cbz (re-pointing the index row).
export async function convertAllCbr(db, onProgress = () => {}) {
  const files = db.prepare("SELECT path FROM library_files WHERE valid=1 AND LOWER(name) LIKE '%.cbr'").all().map((r) => r.path);
  let done = 0, converted = 0, deduped = 0, kept = 0, failed = 0;
  await eachFile(files, async (p) => {
    const target = p.replace(/\.cbr$/i, '.cbz');
    try {
      if (existsSync(target)) {
        // A .cbz of that name is there already. The .cbr is redundant only when
        // the .cbz is whole and holds every one of its pages; two different
        // comics can share a name.
        const was = [await whichFile(p), await whichFile(target)];
        const check = was.includes(null) ? null : await verifyArchive(target);
        const hand = [getFileIssueOverride(db, p), getFileIssueOverride(db, target)];
        if (was.includes(null)) { kept++; logWarn(`Convert CBR: ${path.basename(target)} and the .cbr are not two separate files, so nothing was removed`, 'tools'); }
        else if (hand[0] && hand[1] && hand[0] !== hand[1]) { kept++; logWarn(`Convert CBR: ${path.basename(target)} and the .cbr were assigned to different issues by hand, so both files were kept`, 'tools'); }
        else if (check.skipped) { kept++; logWarn(`Convert CBR: ${path.basename(target)} is too large to check, so both files were kept`, 'tools'); }
        else if (!check.ok) { failed++; console.warn('convert cbr: existing .cbz is unreadable, kept .cbr', p); }
        else if (!await holdsPagesOf(target, p)) { kept++; logWarn(`Convert CBR: ${path.basename(target)} already exists with other pages, so both files were kept`, 'tools'); }
        else {
          const info = await readArchiveInfo(target);
          // Moved or replaced by another job meanwhile: nothing above counts.
          if (!info.ok || await whichFile(p) !== was[0] || await whichFile(target) !== was[1]) throw new Error('the files changed while they were compared');
          // The same goes for an assignment made by hand while they were compared.
          const now = [getFileIssueOverride(db, p), getFileIssueOverride(db, target)];
          if (now[0] !== hand[0] || now[1] !== hand[1]) throw new Error('the files changed while they were compared');
          await fs.unlink(p);
          moveLibraryFile(db, p, target, { keep: true });
          db.prepare('UPDATE library_files SET has_metadata=?, page_count=?, valid=1 WHERE path=?').run(info.hasComicInfo ? 1 : 0, info.pageCount ?? null, target);
          deduped++;
        }
      } else {
        const { cbzPath } = await convertCbrToCbz(p);
        const info = await readArchiveInfo(cbzPath);
        moveLibraryFile(db, p, cbzPath);
        db.prepare('UPDATE library_files SET has_metadata=?, page_count=?, valid=? WHERE path=?')
          .run(info.hasComicInfo ? 1 : 0, info.pageCount ?? null, info.ok ? 1 : 0, cbzPath);
        converted++;
      }
    } catch (e) { failed++; console.warn('convert cbr failed', p, e?.message || e); }
    onProgress({ done: ++done, total: files.length, message: `${converted} converted` });
  });
  return { total: files.length, converted, deduped, failed, ...(kept ? { kept } : {}) };
}

/** Comics whose archive holds another archive instead of pages — the "cbz with
 *  a cbr inside" some releases ship. They open fine, tag fine and look healthy,
 *  and contain nothing to read; the fix is to lift the inner archive's pages to
 *  the top level, in place.
 *
 *  Candidates are files with no pages. Most will not be unwrappable (an empty
 *  stub archive has nothing inside either) and are simply left alone — the
 *  unwrap refuses anything it cannot prove, so running this cannot make a
 *  library worse. */
export async function unwrapNestedArchives(db, onProgress = () => {}) {
  const files = db.prepare(
    `SELECT path FROM library_files
      WHERE COALESCE(page_count, -1) = 0
        AND (LOWER(name) LIKE '%.cbz' OR LOWER(name) LIKE '%.cbr')`,
  ).all().map((r) => r.path);
  let done = 0, unwrapped = 0, skipped = 0, failed = 0;
  await eachFile(files, async (p) => {
    try {
      const r = await unwrapNestedArchive(p);
      if (r.unwrapped) {
        unwrapped++;
        const info = await readArchiveInfo(p);
        db.prepare('UPDATE library_files SET page_count=?, has_metadata=?, valid=?, error=NULL, verified=0 WHERE path=?')
          .run(info.pageCount ?? null, info.hasComicInfo ? 1 : 0, info.ok ? 1 : 0, p);
      } else skipped++;
    } catch (e) {
      failed++;
      logWarn(`unwrap failed: ${p} — ${e?.message || e}`, 'tools');
    }
    onProgress({ done: ++done, total: files.length, message: `${unwrapped} unwrapped` });
  });
  return { total: files.length, unwrapped, skipped, failed };
}

// Re-download every corrupt comic file. Nested archives are unwrapped first
// (fixed in place, nothing to fetch); each remaining corrupt file linked to an
// issue is queued through `queue`, the same reset-and-queue as the series
// page's Re-download. The corrupt file stays until a valid copy is indexed,
// so an issue no source has loses nothing. Files not linked to any issue
// can't be fetched and are only counted. Book and audiobook series are left
// out: their files come from their own plugins' downloads.
export async function redownloadCorrupt(db, onProgress = () => {}, { queue = () => {} } = {}) {
  const unwrap = await unwrapNestedArchives(db, (p) => onProgress({ ...p, message: `unwrapping: ${p.message || ''}` }));
  const rows = db.prepare(`SELECT lf.series_id sid, lf.issue_id iid, lf.cv_issue_id cvid, s.type, ci.issue_number num, ci.name nm
      FROM library_files lf JOIN series s ON s.id = lf.series_id
      LEFT JOIN cv_issues ci ON ci.comicvine_id = lf.cv_issue_id
     WHERE lf.valid = 0`).all().filter((r) => !SELF_DESCRIBED_TYPES.has(r.type || 'comic'));
  const ids = new Set();
  let notMatched = 0;
  for (const r of rows) {
    const id = r.cvid ? ensureCvIssueRow(db, { seriesId: r.sid, cvIssueId: r.cvid, number: r.num, title: r.nm }) : r.iid;
    if (id) ids.add(Number(id)); else notMatched++;
  }
  if (ids.size) await queue([...ids]);
  onProgress({ done: rows.length, total: rows.length, message: `${ids.size} queued` });
  return { unwrapped: unwrap.unwrapped, queued: ids.size, notMatched };
}

// Duplicate copies across every comic. Invalid files a good copy already
// superseded are deleted outright; extra GOOD copies of one issue are
// removed (keeping the best) only with { remove: true } — by default they're
// previewed to the log, since those are files someone chose to keep.
export async function removeAllDuplicates(db, onProgress = () => {}, opts = {}) {
  const series = db.prepare(`SELECT DISTINCT lf.series_id AS id, s.title FROM library_files lf
    JOIN series s ON s.id = lf.series_id WHERE lf.series_id IS NOT NULL`).all();
  let done = 0, removed = 0, extraFound = 0, extraRemoved = 0;
  for (const s of series) {
    try {
      removed += await removeSupersededFiles(db, s.id);
      const r = await removeExtraCopies(db, s.id, { dryRun: !opts.remove });
      extraFound += r.removed;
      if (opts.remove) extraRemoved += r.removed;
      else for (const n of r.deleted) logWarn(`duplicate copy (preview): ${s.title} — ${n}`, 'tools');
    } catch { /* skip */ }
    onProgress({ done: ++done, total: series.length, message: `${removed + extraRemoved} removed${!opts.remove && extraFound ? `, ${extraFound} extra copies previewed` : ''}` });
  }
  return opts.remove
    ? { seriesChecked: series.length, removed: removed + extraRemoved }
    : { seriesChecked: series.length, removed, extraCopiesPreviewed: extraFound };
}

// Deep integrity check of every archive; updates valid/error and prunes files
// that have vanished from disk.
export async function verifyLibrary(db, onProgress = () => {}, { corruptOnly = false } = {}) {
  // corruptOnly re-checks just the files currently flagged bad — a fast pass to
  // confirm fixes (mislabeled formats, off-by-one sizes) cleared them, instead of
  // deep-reading the whole library.
  // Only archives the comic pipeline owns — rows other indexers put here
  // (e.g. a plugin's ebook files) have their own health story. PDFs are a
  // comic format here and verify as PDFs (header + page objects).
  const files = db.prepare(
    corruptOnly ? 'SELECT path FROM library_files WHERE valid=0' : 'SELECT path FROM library_files',
  ).all().map((r) => r.path).filter((p) => COMIC_RE.test(p) || /\.(zip|rar|pdf)$/i.test(p));
  let done = 0, ok = 0, corrupt = 0, missing = 0, repacked = 0, unreachable = 0;
  await eachFile(files, async (p) => {
    try {
      const st = await fs.stat(p).catch(() => null);
      if (!st) {
        // Only treat this as "deleted" when its FOLDER is still reachable — if the
        // folder is gone too, the share is down (or the network blipped), and
        // deleting rows would wipe the index for an outage. Keep those rows.
        const parentOk = await fs.stat(path.dirname(p)).then(() => true).catch(() => false);
        if (parentOk) { deleteLibraryFile(db, p); missing++; }
        else unreachable++;
      }
      else {
        // A file with a .cbz/.zip name but RAR bytes inside reads fine now (we
        // sniff), but its extension still lies. Repack it in place into a real
        // ZIP so the name is honest and it stops needing the memory-heavy RAR
        // path. Only touches confirmed mismatches; a genuine .cbr is left for the
        // dedicated convert tool. A successful repack extracts every entry, which
        // IS the deep integrity check — so we skip the redundant verifyArchive
        // (a whole second read+inflate over the share) and just refresh metadata.
        if (/\.(cbz|zip)$/i.test(p) && (await sniffFormat(p)) === 'cbr') {
          try {
            await repackRarAsZip(p);
            repacked++;
            const info = await readArchiveInfo(p); // cheap now — real zip central directory
            db.prepare('UPDATE library_files SET valid=1, error=NULL, verified=1, page_count=COALESCE(?, page_count), has_metadata=? WHERE path=?')
              .run(info.pageCount ?? null, info.hasComicInfo ? 1 : 0, p);
            ok++;
            onProgress({ done: ++done, total: files.length, message: `${corrupt} corrupt, ${repacked} repacked` });
            return;
          } catch (e) { console.warn('repack failed', p, e?.message || e); /* fall through to a normal verify */ }
        }
        const v = await verifyArchive(p);
        db.prepare('UPDATE library_files SET valid=?, error=?, verified=1 WHERE path=?').run(v.ok ? 1 : 0, v.ok ? null : v.error, p);
        v.ok ? ok++ : corrupt++;
      }
    } catch (e) { corrupt++; console.warn('verify failed', p, e?.message || e); }
    onProgress({ done: ++done, total: files.length, message: `${corrupt} corrupt${repacked ? `, ${repacked} repacked` : ''}` });
  });
  if (unreachable) logWarn(`Verify: ${unreachable} file(s) were unreachable (share down?) — their rows were kept, not pruned.`, 'tools');
  return { total: files.length, ok, corrupt, missing, repacked, ...(unreachable ? { unreachable } : {}) };
}

// Walk every root folder and index all comic files — discovers files not yet in
// the library, refreshes changed ones, and prunes deleted rows. This is what
// brings the index up to the true on-disk count so the other tools cover
// everything.
// Temp files our own writers create (atomic-write .part, tagger .tag-*) can be
// stranded by a crash mid-write. Sweep ones old enough that no writer can still
// own them. Uses the shared recursive walker. Only OUR names: a library tree
// can be shared with a browser, JDownloader or aria2, whose own .part files
// are someone else's partial downloads.
export const TEMP_FILE_RE = /(\.(?:cbz|cbr|pdf|xml)\.part$|^\.tag-\d+-)/i;
const TEMP_MAX_AGE_MS = 24 * 3600 * 1000;
async function sweepTempFiles(dir) {
  let swept = 0;
  for (const p of await walkFiles(dir)) {
    if (!TEMP_FILE_RE.test(path.basename(p))) continue;
    const st = await fs.stat(p).catch(() => null);
    if (st && Date.now() - st.mtimeMs > TEMP_MAX_AGE_MS) {
      await fs.unlink(p).catch(() => {});
      swept++;
    }
  }
  return swept;
}

export async function scanEntireLibrary(db, roots, onProgress = () => {}) {
  let base = 0;
  // One seen-set across ALL roots, pruned once at the end — and only when every
  // root was reachable. Pruning per-root would delete the other roots' rows, and
  // pruning after an unreachable root (share down) would wipe the whole index.
  const seen = new Set();
  const since = librarySnapshot(db);
  let unreachable = 0, swept = 0;
  for (const root of roots) {
    let rootTotal = 0;
    const r = await indexLibrary({ db, dir: root, collect: seen, onProgress: (p) => {
      rootTotal = p.total;
      onProgress({ done: base + p.done, total: base + p.total, message: String(root).split(/[\\/]/).filter(Boolean).pop() || root });
    } });
    if (r?.error) { unreachable++; logWarn(`Library scan: ${r.error} — skipping (nothing pruned)`, 'tools'); }
    else swept += await sweepTempFiles(root); // crash-stranded .part/.tag-* litter
    base += rootTotal;
  }
  if (!unreachable && seen.size > 0) pruneLibraryFiles(db, seen, COMIC_RE, since); // comic files only — other indexers own their own rows
  const s = libraryStats(db);
  return { files: s.total, tagged: s.tagged, untagged: s.untagged, corrupt: s.corrupt, ...(swept ? { tempSwept: swept } : {}), ...(unreachable ? { unreachableRoots: unreachable } : {}) };
}

// Rename library files to the configured file pattern (Settings → Library →
// File organization) so imported scene-named files converge with downloaded
// ones. Same naming core as downloads and the reorganize tool. Only valid,
// CV-linked files, renamed in place (same folder); a name collision skips.
export async function renameAllFiles(db, onProgress = () => {}) {
  const rows = db.prepare(`SELECT lf.path, ci.issue_number, ci.name issue_name, ci.cover_date,
      cv.name series_name, cv.publisher, cv.start_year,
      COALESCE(s.type, (SELECT type FROM series WHERE cv_id = cv.comicvine_id LIMIT 1)) series_type
    FROM library_files lf
    LEFT JOIN series s ON s.id = lf.series_id
    JOIN cv_issues ci ON ci.comicvine_id = lf.cv_issue_id
    JOIN cv_series cv ON cv.comicvine_id = ci.cv_series_id
    WHERE lf.valid = 1 AND lf.cv_issue_id IS NOT NULL`).all();
  let done = 0, renamed = 0, unchanged = 0, collisions = 0;
  for (const r of rows) {
    const ext = path.extname(r.path).toLowerCase();
    const stem = fileStemFromPattern(
      { title: r.series_name, publisher: r.publisher, year: r.start_year, type: r.series_type || 'comic' },
      { issue_number: r.issue_number, title: r.issue_name, cover_date: r.cover_date },
      config.filePattern,
    );
    const target = path.join(path.dirname(r.path), stem + ext);
    if (target === r.path) unchanged++;
    else if (existsSync(target)) collisions++;
    else {
      try {
        await fs.rename(r.path, target);
        // The sidecar metadata file (same basename, .xml) renames in step.
        const side = sidecarPath(r.path);
        if (side !== r.path) await fs.rename(side, sidecarPath(target)).catch(() => {});
        moveLibraryFile(db, r.path, target);
        renamed++;
      } catch (e) { collisions++; console.warn('rename failed', r.path, e?.message || e); }
    }
    onProgress({ done: ++done, total: rows.length, message: `${renamed} renamed` });
  }
  return { total: rows.length, renamed, unchanged, collisions };
}

// Snapshot the database (SQLite online backup — safe while the app is running)
// into backups/ next to the live file, keeping the newest KEEP_BACKUPS. The
// catalog is the app's crown jewels; this is the cheap insurance policy.
const KEEP_BACKUPS = 5;
export async function backupDatabase(db, dbPath, onProgress = () => {}) {
  const dir = path.join(path.dirname(dbPath), 'backups');
  await fs.mkdir(dir, { recursive: true });
  const dest = path.join(dir, `catalog-${Date.now()}.db`);
  onProgress({ done: 0, total: 1, message: 'copying…' });
  await db.backup(dest);
  const all = (await fs.readdir(dir)).filter((f) => /^catalog-\d+\.db$/.test(f)).sort();
  for (const f of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) {
    await fs.unlink(path.join(dir, f)).catch(() => {});
  }
  const st = await fs.stat(dest);
  onProgress({ done: 1, total: 1, message: path.basename(dest) });
  return { backupMB: Math.max(1, Math.round(st.size / 1e6)), kept: Math.min(all.length, KEEP_BACKUPS) };
}

// Re-map owned files to ComicVine issues for every matched series (useful after
// issue-number parsing improvements, or to repair a stale rollup).
export async function relinkAllCv(db, onProgress = () => {}) {
  const r = await relinkMatchedSeries(db, {
    onProgress: (p) => onProgress({ done: p.done, total: p.total, message: `${p.filesLinked} linked` }),
  });
  return { seriesRelinked: r.series, filesLinked: r.filesLinked };
}

// Ghost series: legacy scrape-era catalog rows — never ComicVine-matched, not a
// plugin-owned (self-described) type, and holding zero valid files. Their
// "wanted" issues pollute the Wanted tab yet can never download (sources
// resolve via ComicVine now), and the normal untrack path deliberately KEEPS
// legacy rows, so users can't clear them from the UI. Default run is a
// PREVIEW; { remove: true } deletes series + issues + follows outright.
export async function removeGhostSeries(db, onProgress = () => {}, opts = {}) {
  const ghosts = db.prepare(`
    SELECT s.id, s.title, s.type FROM series s
    WHERE s.cv_id IS NULL
      AND (s.url IS NULL OR s.url NOT LIKE 'cv:%')
      AND NOT EXISTS (SELECT 1 FROM library_files lf WHERE lf.series_id = s.id AND lf.valid = 1)
  `).all().filter((s) => !SELF_DESCRIBED_TYPES.has(s.type || 'comic'));
  if (!opts.remove) {
    // Preview: log the full list so the operator can inspect before deleting.
    for (const g of ghosts) logWarn(`ghost series (preview): ${g.title} [id ${g.id}]`, 'tools');
    onProgress({ done: ghosts.length, total: ghosts.length });
    return { ghostsFound: ghosts.length, removed: 0 };
  }
  let done = 0;
  const del = db.transaction((g) => {
    db.prepare('DELETE FROM issues WHERE series_id=?').run(g.id);
    db.prepare('DELETE FROM user_follows WHERE series_id=?').run(g.id);
    db.prepare('DELETE FROM library_files WHERE series_id=?').run(g.id); // invalid leftovers
    db.prepare('DELETE FROM series WHERE id=?').run(g.id);
  });
  for (const g of ghosts) {
    del(g);
    logWarn(`ghost series removed: ${g.title} [id ${g.id}]`, 'tools');
    onProgress({ done: ++done, total: ghosts.length, message: g.title });
  }
  return { ghostsFound: ghosts.length, removed: done };
}
