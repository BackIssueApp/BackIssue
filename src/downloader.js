import path from 'node:path';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import JSZip from 'jszip';
import { PDFDocument } from 'pdf-lib';
import { pdfToCbz, epubToCbz, isEpub } from './cbzconvert.js';
import config from './config.js';
import fsp from 'node:fs/promises';
import { getLibraryFile, upsertLibraryFile, linkLibraryFile, deleteLibraryFile, claimNextQueued, setIssueStatus, getSeriesById, getCvSeries, listIssues, recordGrab, recordImport, seriesSearchNames, withIssueDates } from './db.js';
import { detectEdition } from './editions.js';
import { fileStemFromPattern } from './naming.js';
import { resolveSeriesDir } from './paths.js';
import { indexDownloadedFile } from './library.js';
import { tagCbzBuffer, taggingEnabled, xmlForIssue, writeSidecar, tagPlacementFor } from './metatagger.js';
import { cbrBufferToCbz, unwrapNestedBuffer, isImageName, readArchiveInfo, sidecarPath, tempNameFor, comicInfoOf, pdfBufferProblem, zipIsWhole } from './archive.js';
import { makeCvClient } from './cv.js';
import { nameTaken, claimNames, moveToFreeName } from './claims.js';
// NOTE: sources/index.js is imported lazily inside runQueue to avoid a module
// cycle (a source that builds files imports from here).

export { detectEdition }; // re-exported for existing importers

// The trailing numeric id of a source URL (used to disambiguate a duplicate
// filename). Returns the id string, or null for URLs without one (e.g. cvissue:).
export function trailingIdFromUrl(url) {
  const m = String(url).match(/\/(\d+)(?:[#?].*)?$/);
  return m ? m[1] : null;
}

export function safeName(s) {
  return String(s).replace(/[<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const MONTHS =['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

const pad3 = (n) => { const s = String(n ?? ''); return /^\d+$/.test(s) ? s.padStart(3, '0') : safeName(s); };

// Filename library managers (Komga/Kavita/Mylar) parse cleanly: "Series VYYYY #NNN (Month
// YYYY)" — series without an inline year, V<volume year>, '#' + zero-padded
// number, optional cover date. Special editions become "Series VYYYY <Type> #NNN"
// (e.g. "… Annual #001", "… TPB #002") so they don't collide with the issue of
// the same number. `issueTitle` (the source chapter title) drives edition detection.
export function comicFileName(seriesTitle, number, issueDate, issueTitle, year) {
  const volYear = year || yearFromTitle(seriesTitle);
  const cleanSeries = safeName(String(seriesTitle).replace(/\([^)]*\)\s*$/, '').trim());
  const ed = issueTitle ? detectEdition(issueTitle) : null;
  let core;
  if (ed) core = ed.num != null ? `${ed.type} #${pad3(ed.num)}` : ed.type;
  else core = `#${pad3(number)}`;
  let name = `${cleanSeries}${volYear ? ` V${volYear}` : ''} ${core}`.replace(/\s+/g, ' ').trim();
  const d = issueDate && String(issueDate).match(/^(\d{4})-(\d{2})/);
  if (d) name += ` (${MONTHS[Number(d[2]) - 1]} ${d[1]})`;
  return name;
}

export function targetPath(seriesTitle, issue, format = 'cbz', year, baseDir, type = 'comic') {
  const folder = safeName(seriesTitle);
  const ext = format === 'pdf' ? 'pdf' : format === 'cbr' ? 'cbr' : 'cbz';
  const hasNum = issue.issue_number != null && /[\d½¼¾⅓⅔⅛]/.test(String(issue.issue_number));
  const ed = detectEdition(issue.title);
  const stem = (hasNum || ed)
    ? fileStemFromPattern({ title: seriesTitle, publisher: issue.publisher || '', year, type }, issue, config.filePattern)
    : `${folder} - ${safeName(issue.title)}`;
  // Save into the comic's own folder when we have one; else legacy downloads/<Series>.
  const dir = baseDir || path.join(config.downloadsDir, folder);
  return path.join(dir, `${stem}.${ext}`);
}

export async function buildCbz(pages) {
  const zip = new JSZip();
  for (const p of pages) zip.file(p.name, p.buffer);
  return zip.generateAsync({ type: 'nodebuffer' });
}

export function pdfEmbeddable(pages) {
  return pages.every((p) => /\.(jpe?g|png)$/i.test(p.name));
}

export async function buildPdf(pages, meta = {}) {
  const doc = await PDFDocument.create();
  if (meta.title) doc.setTitle(meta.title);
  if (meta.publisher) doc.setAuthor(meta.publisher);
  if (meta.seriesTitle) doc.setSubject(meta.seriesTitle);
  for (const p of pages) {
    const img = /\.png$/i.test(p.name) ? await doc.embedPng(p.buffer) : await doc.embedJpg(p.buffer);
    const page = doc.addPage([img.width, img.height]);
    page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
  }
  return Buffer.from(await doc.save());
}

export function yearFromTitle(title) {
  const m = String(title).match(/\((\d{4})/);
  return m ? m[1] : null;
}

// Clean series name for ComicVine search: drop a trailing "(year)" / "[tag]"
// (repeated), keep colons/apostrophes. e.g. "Injustice: Gods Among Us [I]" -> "Injustice: Gods Among Us".
export function seriesForSearch(title) {
  let s = String(title ?? '').trim();
  let prev;
  do { prev = s; s = s.replace(/\s*\([^)]*\)\s*$/, '').replace(/\s*\[[^\]]*\]\s*$/, '').trim(); } while (s !== prev);
  return s;
}

// Write a finished download to its destination (creating the folder). The
// bytes go to "<dest>.part" first and are renamed into place, so a crash or a
// scan mid-write never sees a truncated comic under the real name (a stranded
// .part is swept by the library scan).
export async function placeFile({ buffer, destPath }) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const part = tempNameFor(destPath);
  try {
    await fsp.writeFile(part, buffer);
    await moveToFreeName(part, destPath);
  } catch (e) {
    await fsp.rm(part, { force: true }).catch(() => {});
    throw e;
  }
  return { path: destPath };
}

// Is there a comic or a metadata file of this name, in any format? They share
// one metadata file, so a second comic under the name would get the first's.
const stemTaken = (p) => ['cbz', 'cbr', 'pdf', 'zip', 'rar', 'xml'].flatMap((x) => [x, x.toUpperCase()])
  .some((x) => nameTaken(p.replace(/[^.\\/]+$/, x)));

// The name, and that of the metadata file that would go with it: one left there
// by another comic is read before what is inside the new one.
const tagTaken = (p) => nameTaken(p) || nameTaken(sidecarPath(p));

function uniquePath(p, taken) {
  const m = p.match(/^(.*?)(\.[^.\/\\]+)$/);
  const base = m ? m[1] : p, ext = m ? m[2] : '';
  let i = 2;
  while (taken(`${base} (${i})${ext}`)) i++;
  return `${base} (${i})${ext}`;
}

// Shared import step for every download source: take a finished comic (buffer or
// a file on disk), bake in the ComicVine ComicInfo.xml (if provided), and place
// it in the comic's folder. Returns { path, tagged }.
export async function finalizeComic({ buffer, srcPath, format = 'cbz', issue, seriesTitle, seriesYear, seriesPath, seriesType = 'comic', comicInfoXml = null, tagPlacement = 'embed', verified = false, onPlace = () => {} }) {
  let buf = buffer || (srcPath ? await fsp.readFile(srcPath) : null);
  if (!buf) throw new Error('no comic data to finalize');
  const sidecar = tagPlacement === 'sidecar';
  let wrapperInfo = null, noInfo = false, damaged = false; // metadata that can't be read; pages that differ from their checksums
  // Sniff the REAL container from magic bytes, not the source's extension — a
  // source can hand us a .cbr (RAR) or a mislabeled file. A RAR must be repacked
  // to a real zip before we can tag it (tagCbzBuffer is JSZip) or file it as
  // .cbz; otherwise JSZip throws "Can't find end of central directory". This is
  // the download-import conversion path cbrBufferToCbz is meant to own.
  if (buf[0] === 0x50 && buf[1] === 0x4b) {                                   // "PK" → ZIP
    format = 'cbz';
    // A fixed-layout EPUB (official digital manga, mostly) is a zip of one
    // image per page: with the option on, copy the pages out as a CBZ so the
    // file can be tagged and read like any other comic.
    // An EPUB under a .cbz name would be a lie, so it converts or is refused.
    if (await isEpub(buf)) {
      if (!config.convertToCbz) throw notWanted('EPUB download not imported: converting downloads to CBZ is turned off in Settings');
      const c = await epubToCbz(buf);
      if (!c.buffer) throw notWanted(`EPUB could not be converted to CBZ: ${c.reason}`);
      buf = c.buffer;
    }
    // A zip is not automatically a comic. Some releases are a .cbz wrapped
    // around a .cbr: the magic bytes say zip, it tags cleanly, and there is
    // nothing inside to read. Straighten it out HERE, before it is written,
    // rather than filing a file the library will have to flag later.
    const un = await unwrapNestedBuffer(buf);
    if (un.buffer) { buf = un.buffer; noInfo = !!un.unreadableInfo; wrapperInfo = un.wrapperInfo; }
    else if (un.reason !== 'already has pages') {
      throw new Error(`downloaded file has no pages (${un.reason}) — the source copy is not a readable comic`);
    }
    damaged = !(await zipIsWhole(buf));
  }
  else if (buf.toString('latin1', 0, 4) === 'Rar!') {                         // "Rar!" → repack
    // Repack RAR → CBZ so it can be tagged and read as a zip. A RAR too large
    // to extract in memory (the WASM-heap ceiling) is filed AS-IS: the app
    // reads CBR natively — it just can't be repacked or ComicInfo-tagged.
    // Sidecar placement skips the repack entirely: metadata lands next to the
    // file, so the RAR can stay byte-identical to what the source shared.
    // Unpacking it is still the test that every page is whole.
    if (sidecar && verified) format = 'cbr';
    else {
      try { const cbz = await cbrBufferToCbz(buf); if (sidecar) format = 'cbr'; else { buf = cbz; format = 'cbz'; } }
      catch (e) {
        if (!/too large to convert/i.test(String(e?.message))) throw e;
        format = 'cbr'; // keep the raw RAR bytes; file it as .cbr
      }
    }
  }
  else if (buf.toString('latin1', 0, 4) === '%PDF') {                         // "%PDF"
    format = 'pdf';
    const problem = pdfBufferProblem(buf);
    if (problem) throw new Error(problem);
    // Same for a PDF of one image per page: the images are copied out as they
    // are (never rendered). Anything else stays a PDF, with the reason logged.
    if (config.convertToCbz) {
      const c = await pdfToCbz(buf);
      if (c.buffer) { buf = c.buffer; format = 'cbz'; }
      else console.warn(`${seriesTitle}: PDF kept as PDF — ${c.reason}`);
    }
  }
  else {
    // Unrecognizable container = a corrupt/bogus download (truncated file, an
    // error page, junk a peer shares). Fail CLEARLY here rather than letting
    // the zip tagger throw its cryptic 'end of central directory' error.
    throw new Error('downloaded file is not a comic archive (corrupt or bogus source copy)');
  }

  // "Rename downloads" off: keep the source's original filename (usenet/torrent
  // completed files have one) — still filed into the comic's folder, with the
  // extension corrected to the sniffed container. Built-from-pages downloads
  // have no original name, so those always use the pattern.
  let dest;
  if (!config.renameDownloads && srcPath) {
    const stem = safeName(path.basename(srcPath).replace(/\.[^.]+$/, ''));
    const dir = seriesPath || path.join(config.downloadsDir, safeName(seriesTitle));
    dest = path.join(dir, `${stem}.${format === 'pdf' ? 'pdf' : format === 'cbr' ? 'cbr' : 'cbz'}`);
  } else {
    dest = targetPath(seriesTitle, issue, format, seriesYear, seriesPath, seriesType);
  }
  // The pattern name may still hold the copy this download replaces (a
  // re-download keeps the old file until the new one proves good), so file
  // beside it; finishImport moves the new file onto the clean name once the
  // old copy has been superseded.
  const cleanPath = dest;
  // Beside-the-file metadata is named after the comic whatever its format, so
  // that name has to be free too.
  const taken = sidecar ? stemTaken : tagTaken;
  if (taken(dest)) {
    const cid = trailingIdFromUrl(issue.url); // stable source id when present
    const byId = cid ? dest.replace(/(\.(?:cbz|cbr|pdf))$/i, ` (${cid})$1`) : null;
    dest = byId && !taken(byId) ? byId : uniquePath(dest, taken);
  }
  const release = claimNames(dest, ...(sidecar ? [sidecarPath(dest)] : []));
  try {
  let tagged = false;
  let original = null; // what the download said about itself, before our own tag covers it
  onPlace(dest);
  if (sidecar) {
    // Never rewrite the archive: place the exact downloaded bytes, then put
    // the metadata beside them.
    await placeFile({ buffer: buf, destPath: dest });
    const info = await readArchiveInfo(dest);
    original = format === 'cbz' ? await comicInfoOf(buf) : info.claims?.length ? { ...info.claims[0], also: info.claims.slice(1) } : null;
    if (comicInfoXml && /\.(cbz|cbr)$/i.test(dest)) {
      // The comic is in place: without its metadata file it is still a good import.
      try { await writeSidecar(dest, comicInfoXml); tagged = true; }
      catch (e) { console.warn(`could not write the metadata file for ${dest}: ${e?.message || e}`); }
    }
  } else {
    if (format === 'cbz') original = await comicInfoOf(buf);
    if (format === 'cbz' && comicInfoXml) { buf = await tagCbzBuffer(buf, comicInfoXml); tagged = true; }
    await placeFile({ buffer: buf, destPath: dest });
  }
  if (wrapperInfo) original = { ...wrapperInfo, also: [...(wrapperInfo.also || []), ...(original ? [original, ...(original.also || [])] : [])] };
  if (noInfo || damaged) original = { ...original, unreadable: true };
  return { path: dest, tagged, cleanPath, original, sidecar };
  } finally { release(); } // the file itself holds the name now
}

// This copy can't be imported and fetching it again won't change that: the
// next source gets its turn instead of a retry.
const notWanted = (message) => Object.assign(new Error(message), { noRetry: true });

// Recover issues left in 'downloading' by a previous crashed/killed run. Runs
// once at boot (never while a queue is live — those rows are someone's
// in-flight work). A readable comic at the issue's real destination means the
// download finished (no duplicate re-download); otherwise back to 'queued' — it
// resumes with the rest of the queue when the boot kick-off runs.
export async function reconcileDownloading(db) {
  for (const status of ['downloading', 'tagging']) {
    for (const issue of listIssues(db, { status })) {
      const f = issueFiling(db, issue);
      const dated = withIssueDates(db, issue, f.series?.cv_id);
      // One on record as expected for this issue, wherever it was put.
      const landed = db.prepare('SELECT path FROM library_files WHERE issue_id=? AND doubtful=1 AND mtime=0').all(issue.id);
      let existing = null;
      for (const { path: p } of landed) if (!existing && existsSync(p) && (await readArchiveInfo(p)).ok) {
        existing = p;
        // What it said about itself is not known any more, so it stays in doubt.
        const cvIssueId = Number((/^cvissue:(\d+)$/.exec(String(issue.url || '')) || [])[1]) || null;
        await indexDownloadedFile(db, { path: p, seriesId: issue.series_id, issueId: issue.id, cvId: f.series?.cv_id, cvIssueId, original: { unreadable: true } });
      }
      for (const fmt of existing ? [] : ['cbz', 'cbr', 'pdf']) {
        const p = targetPath(f.seriesTitle, dated, fmt, f.seriesYear, f.seriesPath, f.seriesType);
        // A copy the library already lists was there before this download (a
        // re-download keeps it until the new one is in), so it proves nothing.
        if (existsSync(p) && !getLibraryFile(db, p) && (await readArchiveInfo(p)).ok) { existing = p; break; }
      }
      if (existing) setIssueStatus(db, issue.id, 'done', { filePath: existing });
      else setIssueStatus(db, issue.id, 'queued');
    }
  }
}

// Where an issue files: the display title/publisher/year and the target
// folder. The synchronous part of buildIssueContext, shared with recovery.
function issueFiling(db, issue) {
  const series = getSeriesById(db, issue.series_id);
  const cv = series?.cv_id ? getCvSeries(db, series.cv_id) : null;
  const seriesTitle = cv?.name || series?.title || 'Unknown';
  const publisher = cv?.publisher || series?.publisher;
  const seriesYear = cv?.start_year || series?.year;
  const seriesPath = series ? resolveSeriesDir(db, series) : undefined;
  const seriesType = series?.type || 'comic';
  return { series, cv, seriesTitle, publisher, seriesYear, seriesPath, seriesType };
}

// Build the ComicVine-derived context an issue needs for filing + tagging:
// the display title/publisher/year, the target folder, and the ComicInfo.xml.
// Shared by the download worker and the background monitor. `cvClient` is a
// lazy getter so a keyless/tagging-off run never constructs a client.
export async function buildIssueContext(db, issue, cvClient) {
  const { series, cv, seriesTitle, publisher, seriesYear, seriesPath, seriesType } = issueFiling(db, issue);
  // Every name a source may find this volume under (title + CV/user aliases) —
  // used to search and match indexers that name it differently.
  const seriesNames = series ? seriesSearchNames(db, series.id) : [seriesTitle];
  let comicInfoXml = null;
  if (taggingEnabled() && series?.cv_id) {
    try { comicInfoXml = await xmlForIssue(db, cvClient(), series, issue.issue_number); }
    catch (e) { console.warn('comicinfo build failed', issue.title, e?.message || e); }
  }
  const tagPlacement = tagPlacementFor(db, series?.id);
  return { series, cv, seriesTitle, seriesNames, publisher, seriesYear, seriesPath, seriesType, comicInfoXml, tagPlacement };
}

// A download that had to file beside an existing copy (a re-download) takes
// the clean pattern name once indexing superseded that copy. Best effort: the
// suffixed name is a valid place to stay.
async function takeCleanName(db, result) {
  const { path: from, cleanPath: to } = result;
  const side = sidecarPath(from);
  const hasSide = !!side && side !== from && existsSync(side);
  if (!to || to === from || (hasSide || result.sidecar ? stemTaken : tagTaken)(to)) return;
  const release = claimNames(to, sidecarPath(to));
  try {
    await moveToFreeName(from, to);
    if (hasSide) await fsp.rename(side, sidecarPath(to)).catch(() => {});
    result.path = to;
    db.prepare('DELETE FROM library_files WHERE path=?').run(to); // a stale row: the file was gone
    db.prepare('UPDATE library_files SET path=?, name=? WHERE path=?').run(to, path.basename(to), from);
    db.prepare('UPDATE issues SET file_path=? WHERE file_path=?').run(to, from);
  } catch (e) { console.warn('rename to clean name failed', from, e?.message || e); }
  finally { release(); }
}

// Shared import tail: place the finished comic, mark the issue done, index it as
// owned, and emit tag-log/done progress. Used by both the immediate download path
// and the deferred (usenet) monitor.
// The file goes on record as in doubt before it is there: after a crash in
// between, a scan would find a file with our own tag and trust it. No size and
// no time, so the scan reads it. Returns what puts the record back as it was.
function expectFile(db, p, issue) {
  const before = getLibraryFile(db, p);
  db.transaction(() => {
    upsertLibraryFile(db, { path: p, dir: path.dirname(p), name: path.basename(p), size: 0, mtime: 0, valid: 0 });
    linkLibraryFile(db, p, issue.series_id, issue.id);
    db.prepare('UPDATE library_files SET doubtful=1 WHERE path=?').run(p);
  })();
  return db.transaction(() => {
    deleteLibraryFile(db, p);
    const cols = before && Object.keys(before);
    if (cols) db.prepare(`INSERT INTO library_files (${cols.join(',')}) VALUES (${cols.map((c) => `@${c}`).join(',')})`).run(before);
  });
}

export async function finishImport(db, { issue, ic, fetched, source, onProgress = () => {} }) {
  let expected = null, undo = null;
  const onPlace = (p) => { undo = expectFile(db, p, issue); expected = p; };
  let result;
  try {
    result = await finalizeComic({ ...fetched, onPlace, issue: withIssueDates(db, issue, ic.series?.cv_id), seriesTitle: ic.seriesTitle, seriesYear: ic.seriesYear, seriesPath: ic.seriesPath, seriesType: ic.seriesType, comicInfoXml: ic.comicInfoXml, tagPlacement: ic.tagPlacement });
  } catch (e) {
    if (expected && (e?.code === 'EEXIST' || !existsSync(expected))) undo(); // not there, or not ours
    else if (expected && e && typeof e === 'object') e.placedPath = expected; // there: another try would add a second copy
    throw e;
  }
  // A cvissue:<id> row IS a specific ComicVine issue — pass that identity through
  // so the index links this file authoritatively (a release's embedded ComicInfo
  // can carry a wrong number, which would mislead the number-based relink).
  const cvIssueId = Number((/^cvissue:(\d+)$/.exec(String(issue.url || '')) || [])[1]) || null;
  // The file is on disk from here on: a failure now must not send the caller
  // round its retry loop, which would fetch and place a second copy.
  try {
    setIssueStatus(db, issue.id, 'done', { filePath: result.path });
    // checked: the new file was opened and found good, so the download itself is
    // no longer needed.
    result.checked = false;
    try { result.checked = await indexDownloadedFile(db, { path: result.path, seriesId: issue.series_id, issueId: issue.id, cvId: ic.series?.cv_id, cvIssueId, original: result.original }); }
    catch (e) { console.warn('index downloaded file failed', result.path, e?.message || e); }
    await takeCleanName(db, result);
    recordImport(db, { seriesId: issue.series_id, seriesTitle: ic.seriesTitle, issueTitle: issue.title, issueNumber: issue.issue_number, cvIssueId, source, path: result.path });
  } catch (e) {
    if (e && typeof e === 'object') { e.noRetry = true; e.placedPath = result.path; }
    throw e;
  }
  // The import is complete: a progress listener failing can't undo it.
  try {
    if (taggingEnabled()) {
      onProgress({ event: 'tag-result', issue, series: ic.seriesTitle, source, result: {
        outcome: result.tagged ? 'tagged' : 'no-match',
        reason: result.tagged
          ? (ic.tagPlacement === 'sidecar' ? 'metadata written to sidecar' : 'metadata embedded')
          : (ic.series?.cv_id ? 'no matching issue at the metadata source' : 'series not matched to a metadata record'),
        path: result.path,
      } });
    }
    onProgress({ event: 'done', issue, filePath: result.path, source });
  } catch (e) { console.warn('import progress listener failed', e?.message || e); }
  return result;
}

export async function runQueue({ db, onProgress = () => {}, concurrency = config.downloadConcurrency, isPaused = () => false, pinnedFor = () => null, consumePin = () => {} }) {
  const { orderedSources } = await import('./sources/index.js');
  const { loadPlugins } = await import('./plugins.js');
  await loadPlugins(); // ensure external source plugins are registered
  const sources = orderedSources(config);

  // One CV client per queue run, created lazily (tagging may be off / keyless).
  let cvc = null;
  const cvClient = () => (cvc ||= makeCvClient(config));
  // Keep the worker pool alive briefly while the queue is active so issues added
  // one-at-a-time keep using full concurrency instead of collapsing to one worker.
  let busy = 0;
  let lastActivity = Date.now();
  const IDLE_GRACE_MS = 2000;

  // Each worker pulls queued issues. claimNextQueued marks the issue
  // 'downloading' atomically so two workers never grab the same one. When the
  // queue is empty, a worker idle-polls and exits only once nothing is queued or
  // in flight and the queue has been idle for the grace window. The queue is
  // source-agnostic: a source that needs a browser (e.g. a plugin) owns its own.
  const worker = async () => {
    for (;;) {
      if (isPaused()) { lastActivity = Date.now(); await sleep(400); continue; }
      let issue = null;
      // A claim that throws (SQLITE_BUSY while something holds the write
      // lock) is treated as an empty queue for this poll, not a dead worker.
      try { issue = claimNextQueued(db); }
      catch (e) { console.warn('queue claim failed:', e?.message || e); }
      if (!issue) {
        if (busy === 0 && Date.now() - lastActivity > IDLE_GRACE_MS) break;
        await sleep(250);
        continue;
      }
      lastActivity = Date.now();
      busy++;
      // Every claimed issue ends failed or handled: an unexpected throw (a DB
      // error building its context or recording the outcome) fails THIS issue
      // instead of rejecting the worker, which would strand the issue as
      // 'downloading' and leave the other workers running unsupervised.
      try { await runIssue(issue); }
      catch (err) {
        const reason = String(err?.message || err);
        console.warn(`download failed for issue ${issue.id} (${issue.title}):`, err?.stack || err);
        try { setIssueStatus(db, issue.id, 'failed', { error: reason }); } catch (e) { console.warn('could not mark issue failed', issue.id, e?.message || e); }
        try { onProgress({ event: 'failed', issue, error: reason }); } catch { /* progress is cosmetic */ }
      } finally { consumePin(issue.id); busy--; lastActivity = Date.now(); }
    }
  };

  const runIssue = async (issue) => {
    const ic = await buildIssueContext(db, issue, cvClient);
    const ctx = { db, config, issue: withIssueDates(db, issue, ic.series?.cv_id), ...ic };
    // A manual pick (from the multi-source search) pins a specific candidate
    // from a specific source to this issue: try ONLY that source with that
    // candidate — the user chose it, so don't silently fall through to others.
    // Otherwise try each enabled source in priority order; first match wins.
    const pin = pinnedFor(issue.id);
    const trySources = pin ? sources.filter((s) => s.id === pin.source) : sources;
    let lastErr;
    let handled = false;
    for (const src of trySources) {
      let candidate;
      if (pin && pin.source === src.id) candidate = pin.candidate;
      else {
        // Searching a source is the real (and sometimes slow) work at the
        // start of a download — surface it so the queue row honestly says
        // "Searching…" instead of nothing (or a misleading fallback label).
        onProgress({ event: 'searching', issue, source: src.id, phase: 'searching' });
        try { candidate = await src.find(ctx); }
        catch (err) { lastErr = err; continue; }
      }
      if (!candidate) continue;

      if (src.kind === 'deferred') {
        // Hand off to an external client and record the grab; the background
        // monitor imports it when the client finishes. The worker returns its
        // slot immediately rather than blocking for the whole download.
        try {
          onProgress({ event: 'start', issue, source: src.id });
          const g = await src.grab(candidate, ctx);
          recordGrab(db, { issueId: issue.id, source: src.id, client: g.client, downloadId: g.downloadId, category: g.category, title: g.title, releaseGuid: g.releaseGuid });
          setIssueStatus(db, issue.id, 'grabbed');
          onProgress({ event: 'grabbed', issue, source: src.id, phase: 'grabbed' });
          handled = true;
        } catch (err) { lastErr = err; }
        if (handled) break;
        continue;
      }

      for (let attempt = 1; attempt <= 3 && !handled; attempt++) {
        try {
          onProgress({ event: 'start', issue, source: src.id });
          const fetched = await src.fetch(candidate, ctx, (p) =>
            onProgress({ event: 'page', issue, page: p.done, pages: p.total, source: src.id, phase: p.phase,
              // Optional richer progress (byte-stream sources): unit tells the
              // UI how to read page/pages, bps is speed, detail is a host label.
              unit: p.unit, bps: p.bps, detail: p.detail }));
          await finishImport(db, { issue, ic, fetched, source: src.id, onProgress });
          handled = true;
        } catch (err) {
          lastErr = err;
          // The comic is already on disk (recording it failed): no retry and
          // no next source, either would place a second copy.
          if (err?.placedPath) throw err;
          // A source can mark an error fatal-for-this-issue (err.noRetry) when
          // retrying can't help — e.g. AirDC++ has the file on disk but we
          // can't locate it, so re-searching just loops. Stop the flicker.
          if (err?.noRetry || /too large to unpack/.test(String(err?.message))) break;
          await sleep(config.actionDelayMs * attempt * 2);
        }
      }
      if (handled) break;
    }
    if (!handled) {
      // Distinguish a source erroring from simply finding nothing (lastErr stays
      // undefined when every source's find() returned null) — otherwise the
      // recorded error is the useless literal "undefined".
      const reason = lastErr ? String(lastErr.message || lastErr)
        : sources.length ? 'No enabled source had a match for this issue'
        : 'No download sources are enabled';
      // The queue row only shows the message — log the stack so a generic
      // error (e.g. a driver-level throw) is traceable to its actual source.
      if (lastErr?.stack) console.warn(`download failed for issue ${issue.id} (${issue.title}):`, lastErr.stack);
      setIssueStatus(db, issue.id, 'failed', { error: reason });
      onProgress({ event: 'failed', issue, error: reason });
    }
  };

  const n = Math.max(1, concurrency);
  await Promise.all(Array.from({ length: n }, () => worker()));
}
