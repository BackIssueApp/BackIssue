// Post-process a downloaded comic pack (a per-series pack, or a 0-day weekly pack
// of the whole week's releases). Walk every comic file, parse its series + issue
// number from the scene-style filename, match it to a ComicVine issue in the
// user's collection, and import the wanted, still-missing ones — copying each into
// the library (the pack itself is left in place, e.g. seeding in qBittorrent).
//
// scope.type:
//   'series'     — force every file onto one series' CV volume (manual pack grab).
//   'collection' — match each file to any series already in the collection
//                  (followed/owned); never creates new series (0-day pack).
import fs from 'node:fs/promises';
import path from 'node:path';
import { existsSync, statSync, accessSync, constants } from 'node:fs';
import { parseReleaseName, normalizeSeries, importCompleted, walkFiles, COMIC_EXT, yearScore } from './sources/usenet.js';
import { isCollectedSeries } from './editions.js';
import { normalizeNumber } from './matcher.js';
import { readArchiveInfo } from './archive.js';
import { buildIssueContext, finishImport } from './downloader.js';
import { rankCandidates, addSeriesFromCv } from './cvmatch.js';
import {
  getSeriesById, getCvSeries, listCvIssues, letteredNumbers, ensureCvIssueRow, getIssueById, seriesSearchNames, policyWants
} from './db.js';

// Every comic file in the pack — the shared recursive walker, filtered.
async function walkComics(dir, unread) {
  const files = (await walkFiles(dir, unread)).filter((f) => COMIC_EXT.has(path.extname(f).toLowerCase()));
  // EPUBs last, so a CBZ of the same issue in the pack is the one imported.
  const epub = (f) => /\.epub$/i.test(f);
  return [...files.filter((f) => !epub(f)), ...files.filter(epub)];
}

// A series is in the collection if followed OR backed by a valid file. Build a
// map of every normalized name it's known by (title + CV name + aliases) → the
// ids it can be: a relaunch often keeps the name, so one name can be several runs.
function buildCollectionIndex(db) {
  const rows = db.prepare(`SELECT s.id FROM series s
    WHERE s.followed=1 OR EXISTS(SELECT 1 FROM library_files lf WHERE lf.series_id=s.id AND lf.valid=1)`).all();
  const index = new Map();
  for (const { id } of rows) {
    for (const name of seriesSearchNames(db, id)) {
      const key = normalizeSeries(name);
      if (!key) continue;
      if (!index.has(key)) index.set(key, []);
      if (!index.get(key).includes(id)) index.get(key).push(id);
    }
  }
  return index;
}

// Add-and-follow a new series for a filename's series name by matching it to a
// ComicVine volume. Only auto-accepts a clear, unambiguous name winner (no year is
// passed — a 0-day filename's year is the cover year, not the volume's start year,
// so it would mislead), which safely skips common names with multiple volumes.
// Cached per run so several issues of the same new series resolve once.
async function addNewSeries(db, client, name, cache) {
  const key = normalizeSeries(name);
  if (cache.has(key)) { const c = cache.get(key); if (c instanceof Error) throw c; return c; }
  let result = null;
  try {
    const { best, auto } = rankCandidates({ title: name }, await client.search(name));
    if (best && auto) {
      const r = await addSeriesFromCv(db, client, best.cand.id);
      result = { seriesId: r.seriesId, created: r.outcome === 'created', title: r.title };
    }
  } catch (e) { cache.set(key, e instanceof Error ? e : new Error(String(e))); throw e; } // no answer is not "no such series"
  cache.set(key, result);
  return result;
}

// Find the CV issue in a series' volume whose number matches (½/1/2/0.5 all equal).
function findCvIssue(db, cvSeriesId, number) {
  const want = normalizeNumber(number);
  if (want === '') return null;
  return listCvIssues(db, cvSeriesId).find((ci) => normalizeNumber(ci.issue_number) === want) || null;
}

// Which of the same-named series a pack file belongs to. The number has to exist
// in the run and the release's year has to fit it (yearScore); two runs that fit
// equally well can't be told apart, so neither gets the file.
function pickSeries(db, ids, parsed, numberIn) {
  let best = null, tie = false, wrongYear = false;
  for (const id of ids) {
    const series = getSeriesById(db, id);
    const ci = series?.cv_id && findCvIssue(db, series.cv_id, numberIn(id));
    if (!ci) continue;
    const cv = getCvSeries(db, series.cv_id);
    // A trade or a manga volume is reprinted long after the catalog's date.
    const dated = series.type !== 'manga' && !isCollectedSeries({ kind: cv?.metron_series_type, title: cv?.name || series.title, names: seriesSearchNames(db, id) });
    const score = yearScore(parsed.year, { year: cv?.start_year || series.year, issueYear: dated ? (ci.cover_date || ci.store_date) : null });
    if (score == null) { wrongYear = true; continue; }
    if (!best || score > best.score) { best = { id, score }; tie = false; }
    else if (score === best.score) tie = true;
  }
  if (tie) return { reason: `several series are called "${parsed.series}", and the file does not say which` };
  return best ? { id: best.id } : wrongYear ? { reason: `"${parsed.series}" (${parsed.year}) is another run of that name` } : {};
}

// Has the user left this issue out: a series on "new issues only" from a later
// number, or an issue switched off by hand? Only automatic packs ask.
function leftOut(db, seriesId, cvIssueId) {
  const s = db.prepare('SELECT monitor FROM series WHERE id=?').get(seriesId);
  const off = db.prepare('SELECT want FROM issue_picks WHERE series_id=? AND cv_issue_id=?').get(seriesId, cvIssueId);
  if (off) return !off.want;
  return s?.monitor === 'new' && !policyWants(db, seriesId, cvIssueId);
}

// Is this CV issue already owned? The pack may be deleted on the strength of
// it, so by a good file that is really there and not in doubt. 'unknown' when
// the only copy can't be looked at (a drive that is off, a folder the user
// removed), is in doubt, or is not the file it was when it was last checked.
async function issueOwned(db, cvIssueId) {
  let answer = false;
  for (const f of db.prepare('SELECT path, size, mtime, doubtful FROM library_files WHERE cv_issue_id=? AND valid=1').all(cvIssueId)) {
    try {
      const st = statSync(f.path);
      accessSync(f.path, constants.R_OK);
      if (f.doubtful) { answer = 'unknown'; continue; }
      if (st.isFile() && st.size === f.size && Math.floor(st.mtimeMs) === f.mtime) return true;
      // Another size is another file, which can be another issue. Only its date
      // changes when a folder is copied or restored.
      const info = st.isFile() && st.size === f.size ? await readArchiveInfo(f.path) : null;
      if (info?.ok && !info.unsure && !info.oversized) return true;
      answer = 'unknown';
    }
    catch (e) { if (e?.code !== 'ENOENT' || !existsSync(path.dirname(f.path))) answer = 'unknown'; }
  }
  return answer;
}

/** Wanted files of a pack that are not in the library after processPack ran.
 *  They exist nowhere else, so the download has to stay while there are any. In
 *  a pack for one series a file that could not be placed counts too; a weekly
 *  pack is full of series nobody asked for. `why` says it in words. */
export function packLeftovers(summary, forSeries) {
  const left = summary.failed + (forSeries ? summary.unmatched : 0);
  const first = summary.details.find((d) => d.outcome === 'failed')?.reason;
  return { left, nothing: !summary.total || (left > 0 && !summary.imported && (summary.failed > 0 || !summary.skipped)),
    why: `${left} of ${summary.total}${first ? ` (${first})` : ''}` };
}

export async function processPack(db, { dir, cvClient, scope, dryRun = false, refreshVolume = null, onProgress = () => {} }) {
  // Fail loudly if the pack folder isn't reachable — otherwise a wrong completed-
  // content path mapping silently looks like "0 files, all done" (walkComics would
  // just return []).
  try { await fs.stat(dir); }
  catch { throw new Error(`pack folder not readable: ${dir} — check the completed-content path mapping (Settings → Torrents → Completed content)`); }
  const unread = [];
  const files = await walkComics(dir, unread);
  const index = scope.type === 'collection' ? buildCollectionIndex(db) : null;
  const refreshed = new Set(); // volumes we've already re-pulled from CV this run
  const stale = new Set(); // those that could not be: a missing issue proves nothing then
  const refresh = async (id, cvId) => {
    refreshed.add(cvId);
    try { await refreshVolume(id); } catch { stale.add(cvId); }
  };
  const NO_CATALOG = 'the issue list could not be updated, so the download was kept';
  const newSeriesCache = new Map(); // parsed name → resolved seriesId (or null), for scope.addNew
  let imported = 0, skipped = 0, unmatched = 0, failed = 0, done = 0;
  const details = [];
  const note = (outcome, file, reason) => { details.push({ file: path.basename(file), outcome, reason }); };

  for (const d of unread) { failed++; note('failed', d, 'this folder could not be read'); }

  for (const file of files) {
    const stem = path.basename(file).replace(/\.(cbz|cbr|pdf|zip|rar|epub)$/i, '');
    let parsed = parseReleaseName(stem);
    // The number as one series means it: "065.DEATHS" is not 65 where there is
    // such an issue. Asked again after an issue list was updated.
    const readAs = (id) => parseReleaseName(stem, letteredNumbers(db, getSeriesById(db, id)?.cv_id));
    const numberIn = (id) => readAs(id).number;
    try {
      // 1. Resolve the collection series. With scope.addNew, a series not already
      // in the collection is matched to ComicVine and added+followed (0-day only).
      let seriesId, justAdded = false;
      if (scope.type === 'series') {
        seriesId = scope.seriesId;
      } else {
        const ids = index.get(normalizeSeries(parsed.series)) || [];
        let pick = pickSeries(db, ids, parsed, numberIn);
        if (refreshVolume) {
          // The just-released issue may not be in the catalog cache yet, and
          // the run that lacks the number can be the right one: also when an
          // older run has the number, for a run as new as the release.
          for (const id of ids) {
            const s = getSeriesById(db, id), cvId = s?.cv_id;
            if (!cvId || refreshed.has(cvId) || findCvIssue(db, cvId, numberIn(id))) continue;
            const from = Number(getCvSeries(db, cvId)?.start_year || s.year);
            if (pick.id && !(parsed.year && Math.abs(from - parsed.year) <= 1)) continue;
            await refresh(id, cvId);
          }
          pick = pickSeries(db, ids, parsed, numberIn);
          // A run whose list is out of date could be the right one: any of them
          // when none has the number, else one as new as the release.
          const behind = ids.some((id) => {
            const s = getSeriesById(db, id);
            if (!stale.has(s?.cv_id) || findCvIssue(db, s.cv_id, numberIn(id))) return false;
            const from = Number(getCvSeries(db, s.cv_id)?.start_year || s.year);
            return !pick.id || (parsed.year && Math.abs(from - parsed.year) <= 1);
          });
          if (behind) { failed++; note('failed', file, NO_CATALOG); continue; }
        }
        if (pick.reason) { unmatched++; note('unmatched', file, pick.reason); continue; }
        seriesId = pick.id ?? ids[0] ?? null; // no run has the number: reported below
        if (!seriesId && scope.addNew && cvClient) {
          const added = await addNewSeries(db, cvClient(), parsed.series, newSeriesCache);
          if (added) { seriesId = added.seriesId; justAdded = added.created; index.set(normalizeSeries(parsed.series), [seriesId]); } // reuse for later files
        }
      }
      if (!seriesId) { unmatched++; note('unmatched', file, scope.addNew ? `no confident ComicVine volume to add for "${parsed.series}"` : `series not in collection ("${parsed.series}")`); continue; }
      const series = getSeriesById(db, seriesId);
      if (!series?.cv_id) { unmatched++; note('unmatched', file, 'series not matched to a metadata record'); continue; }
      // A manga series is collected by volume. A chapter file ("c001", "ch. 12")
      // carries a number too, but it is not volume 1: leave it out rather than
      // file chapters 1-13 as volumes 1-13.
      if (series.type === 'manga' && parsed.marker === 'chapter') { unmatched++; note('unmatched', file, `chapter ${parsed.number}, not a volume`); continue; }

      // 2. Match the issue number within that CV volume. If it's missing and we can
      // refresh (0-day: the just-released issue isn't in the CV cache yet), re-pull
      // the volume's issues once and try again.
      parsed = readAs(seriesId);
      let cvIssue = findCvIssue(db, series.cv_id, parsed.number);
      if (!cvIssue && refreshVolume && !refreshed.has(series.cv_id)) {
        await refresh(seriesId, series.cv_id);
        parsed = readAs(seriesId);
        cvIssue = findCvIssue(db, series.cv_id, parsed.number);
      }
      if (!cvIssue && stale.has(series.cv_id)) { failed++; note('failed', file, NO_CATALOG); continue; }
      if (!cvIssue) { unmatched++; note('unmatched', file, `issue #${parsed.number} not in the CV volume`); continue; }

      // 3. Skip issues already owned (fill missing only).
      const owned = await issueOwned(db, cvIssue.comicvine_id);
      if (owned === true) { skipped++; note('skipped', file, 'already owned'); continue; }

      if (scope.type === 'collection' && leftOut(db, seriesId, cvIssue.comicvine_id)) { skipped++; note('skipped', file, 'not monitored'); continue; }
      if (owned === 'unknown') { failed++; note('failed', file, 'the copy in the library can not be read or may be another book, so the download was kept; scan the library if that copy is gone for good'); continue; }

      if (dryRun) { imported++; note('would-import', file, `${getCvSeries(db, series.cv_id)?.name} #${cvIssue.issue_number}`); continue; }

      // 4. Import: create/reuse the issue row and run the shared import tail.
      const issueId = ensureCvIssueRow(db, { seriesId, cvIssueId: cvIssue.comicvine_id, number: cvIssue.issue_number, title: `${series.title} #${cvIssue.issue_number}` });
      const issue = getIssueById(db, issueId);
      const ic = await buildIssueContext(db, issue, cvClient);
      // importCompleted handles .cbz/.pdf (as srcPath) and converts .cbr→cbz /
      // loose images into a buffer — the same importer the download monitor uses.
      const fetched = await importCompleted(file, path.basename(file), { keepRar: ic.tagPlacement === 'sidecar' });
      const placed = await finishImport(db, { issue, ic, fetched, source: 'torrent', onProgress: () => {} });
      if (!placed.checked) { failed++; note('failed', file, 'imported, but the file is damaged or may be another book, so the download was kept'); continue; }
      imported++; note('imported', file, `${ic.seriesTitle} #${cvIssue.issue_number}${justAdded ? ' — new series added + followed' : ''}`);
    } catch (e) {
      failed++; note('failed', file, String(e?.message || e));
    } finally {
      // Report this file's outcome so the caller can log per-import / per-failure.
      const d = details[details.length - 1] || {};
      onProgress({ done: ++done, total: files.length, imported, skipped, unmatched, failed, file: d.file, outcome: d.outcome, reason: d.reason });
    }
  }
  return { total: files.length, imported, skipped, unmatched, failed, details };
}
