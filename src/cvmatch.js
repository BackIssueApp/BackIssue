import { normalizeTitle, extractYear, normalizeNumber } from './matcher.js';
import config from './config.js';
import { upsertCvSeries, upsertCvIssue, setSeriesCv, seriesNeedingCvMatch, listCvIssues, linkFileCvIssue, getSeriesByCvId, createCvSeries, setFollowed, setMonitor, MONITOR_STATES, defaultLibrary, assignSeriesLibrary, getSeriesById, getCvSeries, setSeriesPath, mergeSeriesRows, fileIssueOverridesForSeries, seriesSearchNames } from './db.js';
import { classifyId } from './metadata.js';
import { parseIssueFromFilename, withoutSeriesTitle, fold, withoutChapterRanges } from './scanner.js';
import { normVolume } from './cv.js';
import { poolWithResource } from './pool.js';

// A file's issue number: prefer the embedded ComicInfo number, else parse the filename.
// Candidate issue keys for a file, best first: the ComicInfo <Number> tag,
// then the filename. Both are tried against the volume — a tag that reads
// "1 (of 6)" or a filename the parser can't read must not, on its own, leave a
// perfectly good file unlinked (and its issue "missing").
// A manga file is a volume: its tag carries the number as <Volume>, with no
// <Number>. A four-digit Volume is a start year, and a chapter file's Volume is
// the book it came from, so neither counts. The filename decides when it
// starts with the series' name, since its number is then clear.
// A lettered number ("65.DEATHS", "16.HU", "27AU") is read from the filename
// only when the series has that very issue: "#5.Some Title" is still issue 5.
// It goes before a tag that only kept its digits, and after one that says otherwise.
// `naming` is seriesNaming() for the file's series.
export function fileIssueKeys(f, naming = {}) {
  const keys = [];
  const volume = naming.manga && /^\d{1,3}(\.\d+)?$/.test(String(f.ci_volume ?? '').trim())
    && !/(?<![A-Za-z])(?:c|ch|chapter)\.?\s*\d+(?!\d*[A-Za-z])/i.test(withoutChapterRanges(f.name)) ? String(f.ci_volume).trim() : null;
  // The chapters a volume collects say nothing about its number.
  const name = volume == null ? f.name : withoutChapterRanges(f.name);
  const named = parseIssueFromFilename(name, naming);
  const clear = volume == null || withoutSeriesTitle(name, naming.titles) != null
    || /(?<![A-Za-z0-9])v(?:ol(?:ume)?)?\.?\s*\d{1,3}(?!\d)/i.test(name)
    || /^\s*\d+(?:\.\d+)?(?:[\s_–—-]+v(?:ol(?:ume)?)?\.?\s*\d+)?\s*\.[a-z]+$/i.test(name.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')); // "030.cbz", "030 Vol. 01.cbz"
  const lettered = letteredNumber(name, named, naming);
  const tagCut = lettered && normalizeNumber(f.ci_number) === String(parseFloat(lettered));
  for (const n of [tagCut ? lettered : null, f.ci_number, ...(clear ? [lettered, named ?? volume] : [volume, lettered, named])]) {
    if (n == null || n === '') continue;
    const k = normalizeNumber(n);
    if (k && !keys.includes(k)) keys.push(k);
  }
  return keys;
}

// The lettered issue of this series the filename names, if any. Which number in
// a name is the issue is the parser's call: each candidate is swapped for a
// marker number, and it counts when the parser picks the marker. `plain` is what
// the parser reads without this: another number there stays the issue.
const MARKER = '98765';
function letteredNumber(name, plain, naming) {
  if (!naming.lettered?.size) return null;
  const text = fold(name);
  if (text.includes(MARKER)) return null;
  const rest = withoutSeriesTitle(text, naming.titles) ?? text; // a number in the title is never the issue
  const title = text.slice(0, text.length - rest.length);
  for (const m of rest.matchAll(/(?<![\p{L}\p{N}]|\d\.|(?<![\p{L}\p{N}])-)(?<marked>#\s*|iss(?:ue)?\.?\s*#?\s*)?\d+(?:\.\d+)?\.?[A-Za-z]+(?![\p{L}\p{N}])/giu)) {
    const token = m[0].slice(m.groups.marked?.length ?? 0);
    if (!naming.lettered.has(normalizeNumber(token))) continue;
    if (plain != null && normalizeNumber(plain) !== String(parseFloat(token))) continue;
    if (!m.groups.marked && /^[1-9]\d*(?:pp?|pgs?|pages|c)$/i.test(token)) continue; // "44p", "2c": pages, covers
    const end = m.index + m[0].length;
    const marked = `${title}${rest.slice(0, end - token.length)}${MARKER} ${rest.slice(end)}`;
    if (parseIssueFromFilename(marked, naming) === MARKER) return normalizeNumber(token);
  }
  return null;
}

// One chapter ("c003", "Ch. 12"), not a volume or a volume with its chapters.
function isChapterFile(name, naming) {
  const text = withoutChapterRanges(withoutSeriesTitle(name, naming.titles) ?? name);
  return /(?<![A-Za-z0-9])(?:c|ch|chapter)\.?\s*#?\s*\d+(?:\.\d+)?(?![A-Za-z0-9])/i.test(text)
    || /^[\s_–—-]*\d+(?:\.\d+)?[\s_–—-]+v(?:ol(?:ume)?)?\.?\s*\d+/i.test(text); // "030 Vol. 01"
}

// What reading a number out of a series' filenames needs to know: the names
// the series goes by (`names` are its own, `titles` adds the alternative ones),
// whether its files are volumes, and the lettered issue numbers it has.
export function seriesNaming(db, seriesId, cvSeriesId = null) {
  const s = getSeriesById(db, seriesId);
  const cv = cvSeriesId ?? s?.cv_id;
  const names = [s?.title, cv ? getCvSeries(db, cv)?.name : null].filter(Boolean);
  const lettered = new Set(cv ? db.prepare("SELECT issue_number FROM cv_issues WHERE cv_series_id=? AND issue_number GLOB '*[0-9]*[A-Za-z]*'").pluck().all(cv).map(normalizeNumber) : []);
  return { names, titles: [...names, ...seriesSearchNames(db, seriesId)], manga: s?.type === 'manga', lettered };
}

// Match a series' owned files to CV issues by number and record cv_issue_id on
// each. This is what makes the collection roll up against CV's issue list.
// One transaction per series (a series of 500 files is one commit, not 500).
export function linkFilesToCv(db, seriesId, cvSeriesId) {
  let tx = linkTxs.get(db);
  if (!tx) { tx = db.transaction(linkFilesToCvBody); linkTxs.set(db, tx); }
  return tx(db, seriesId, cvSeriesId);
}
const linkTxs = new WeakMap();
function linkFilesToCvBody(db, seriesId, cvSeriesId) {
  const byNum = new Map();
  const chapters = new Set(); // issues the catalog itself calls chapters
  const ids = new Set();
  const cvRows = db.prepare('SELECT comicvine_id, issue_number, name FROM cv_issues WHERE cv_series_id=? ORDER BY CAST(issue_number AS REAL), issue_number').all(cvSeriesId);
  for (const ci of cvRows) {
    ids.add(ci.comicvine_id);
    if (/^\s*ch(?:apter)?\b|\bch(?:apter)?\.?\s*#?\d/i.test(ci.name || '')) chapters.add(ci.comicvine_id);
    const k = normalizeNumber(ci.issue_number);
    if (k && !byNum.has(k)) byNum.set(k, ci.comicvine_id);
  }
  // A file someone assigned by hand goes where they said — as long as that
  // issue is still in this volume (a re-match to another volume voids it).
  const overrides = fileIssueOverridesForSeries(db, seriesId);
  // Link ALL files (incl. invalid/corrupt ones) by number, so a corrupt copy maps
  // to its CV issue and surfaces as "corrupt" in the detail — not silently missing.
  const files = db.prepare('SELECT path, ci_number, ci_volume, name, cv_issue_id FROM library_files WHERE series_id=?').all(seriesId);
  const naming = seriesNaming(db, seriesId, cvSeriesId);
  let linked = 0;
  for (const f of files) {
    let cvId = overrides.get(f.path) ?? null;
    if (cvId && !ids.has(cvId)) cvId = null;
    const byHand = !!cvId;
    if (!cvId) for (const k of fileIssueKeys(f, naming)) { cvId = byNum.get(k) ?? null; if (cvId) break; }
    // Manga is collected by volume: chapter 3 on its own is not volume 3.
    if (cvId && !byHand && naming.manga && !chapters.has(cvId) && isChapterFile(f.name, naming)) cvId = null;
    if ((f.cv_issue_id ?? null) !== cvId) linkFileCvIssue(db, f.path, cvId); // skip no-op rewrites
    if (cvId) linked++;
  }
  return linked;
}

// Relink many series without freezing the server: a batch of series per
// transaction, yielding to the event loop between batches. `seriesIds` limits
// it to those series (default: every matched series).
export async function relinkMatchedSeries(db, { seriesIds = null, onProgress = () => {} } = {}) {
  let rows = db.prepare('SELECT id, cv_id FROM series WHERE cv_id IS NOT NULL').all();
  if (seriesIds) rows = rows.filter((s) => seriesIds.has(s.id));
  let done = 0, filesLinked = 0;
  for (let i = 0; i < rows.length; i += RELINK_BATCH) {
    const batch = rows.slice(i, i + RELINK_BATCH);
    db.transaction(() => {
      for (const s of batch) {
        try { filesLinked += linkFilesToCv(db, s.id, s.cv_id); } catch { /* skip */ }
      }
    })();
    done += batch.length;
    onProgress({ done, total: rows.length, filesLinked });
    await new Promise((r) => setImmediate(r));
  }
  return { series: rows.length, filesLinked };
}
const RELINK_BATCH = 50;

// Score one CV volume against one of our series. Pure — no network.
// Name is the gate; year and publisher refine confidence.
export function scoreCvCandidate(series, cand) {
  const wn = normalizeTitle(series.title);
  const cn = normalizeTitle(cand.name || '');
  if (!wn || !cn) return { score: 0, reason: 'empty name' };

  let score;
  if (wn === cn) score = 100;
  else if (wn.length > 3 && (cn.includes(wn) || wn.includes(cn))) score = 40;
  else return { score: 0, reason: 'no name match' };

  const sy = series.year ? extractYear(String(series.year)) : null;
  const cy = cand.start_year ? String(cand.start_year) : null;
  let yearNote = 'year unknown';
  if (sy && cy) {
    if (sy === cy) { score += 30; yearNote = 'year match'; }
    else if (Math.abs(Number(sy) - Number(cy)) <= 1) { score += 10; yearNote = 'year ±1'; }
    else { score -= 25; yearNote = 'year differs'; }
  }

  if (series.publisher && cand.publisher) {
    const sp = normalizeTitle(series.publisher), cp = normalizeTitle(cand.publisher);
    if (sp && cp && (sp === cp || sp.includes(cp) || cp.includes(sp))) score += 15;
  }

  // Issue-count sanity. With files on disk, a volume that ends before our
  // highest issue number cannot be the right one — the classic false match is
  // a same-name mini or one-shot from the same year (ComicVine has two 2021
  // "Radiant Black" volumes: 48 issues and 8). Only the count tells them apart.
  let issueNote = '';
  if (series.maxIssue != null && cand.count_of_issues != null) {
    if (Number(cand.count_of_issues) < series.maxIssue) { score -= 40; issueNote = ', too few issues for your files'; }
    else { score += 5; issueNote = ', issue count fits'; }
  }

  return { score, reason: `${wn === cn ? 'exact' : 'partial'} name, ${yearNote}${issueNote}` };
}

// Rank candidates best-first with a confidence label and an auto-accept flag.
// Auto-accept only a confident, clearly-winning match; everything else waits
// for a manual pick so we never silently mislink.
export function rankCandidates(series, candidates) {
  const ranked = (candidates || [])
    .map((cand) => ({ cand, ...scoreCvCandidate(series, cand) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!ranked.length) return { ranked: [], best: null, auto: false };
  const best = ranked[0];
  const margin = best.score - (ranked[1]?.score ?? 0);
  best.confidence = best.score >= 130 ? 'high' : best.score >= 100 ? 'medium' : 'low';
  const auto = best.score >= 130 || (best.score >= 100 && margin >= 30);
  return { ranked, best, auto, margin };
}

// Fetch a ComicVine volume and cache it locally (series metadata + issue stubs).
// THE one fetch+cache step — cacheAndLink, refreshCvVolume, and addSeriesFromCv
// all build on it; don't inline this loop anywhere else.
export async function cacheCvVolume(db, client, cvId) {
  const v = await client.volume(cvId);
  upsertCvSeries(db, v);
  // The catalog the library holds this series under (the first record wins).
  const seriesCatalog = getCvSeries(db, v.id)?.meta_source || v.meta_source || classifyId(v.id);
  // A provider refreshing a volume first cached under another one hands back
  // stubs in its own id space. The rows already here keep their ids (files,
  // wanted rows and reading lists point at them): a foreign stub is matched to
  // one by number and only a genuinely new number gets a row of its own.
  const existing = listCvIssues(db, v.id);
  const known = new Set(existing.map((ci) => ci.comicvine_id));
  const byNum = new Map();
  for (const ci of existing) { const k = normalizeNumber(ci.issue_number); if (k && !byNum.has(k)) byNum.set(k, ci.comicvine_id); }
  for (const iss of v.issues || []) {
    let id = iss.id;
    const stubCatalog = iss.meta_source || classifyId(iss.id);
    if (!known.has(id) && stubCatalog && seriesCatalog && stubCatalog !== seriesCatalog) {
      const k = normalizeNumber(iss.number);
      const prior = k ? byNum.get(k) : null;
      if (prior) id = prior;
    }
    upsertCvIssue(db, { id, cv_series_id: v.id, number: iss.number, name: iss.name, meta_source: id === iss.id ? stubCatalog : null });
  }
  return v;
}

// One row per ComicVine volume. If another series row already points at
// this volume (typically a copy added straight from ComicVine while the
// folder-backed row was mis-matched), fold it into the row being matched —
// its files, wanted rows and follows move over, and its folder is inherited
// if ours has none. Returns how many rows were absorbed.
export function absorbDuplicateRows(db, seriesId, cvId) {
  let merged = 0;
  for (const other of db.prepare('SELECT id FROM series WHERE cv_id = ? AND id <> ?').all(cvId, seriesId)) {
    if (mergeSeriesRows(db, seriesId, other.id)) merged++;
  }
  return merged;
}

// Cache a chosen volume (metadata + issue list) and link the series to it.
// THE step every match flow goes through (Fix match, auto-match, re-check),
// so absorbing a twin row here means no flow can leave two rows on a volume.
export async function cacheAndLink(db, client, seriesId, cvId, { locked = 0 } = {}) {
  const v = await cacheCvVolume(db, client, cvId);
  setSeriesCv(db, seriesId, v.id, { locked });
  absorbDuplicateRows(db, seriesId, v.id);
  linkFilesToCv(db, seriesId, v.id); // link owned files to CV issues so the rollup is CV-based
  return v;
}

/** Tool: merge series rows that share a ComicVine volume. The keeper is the
 *  folder-backed row (else the one with more files, else the older); the
 *  others fold into it and its files are re-linked. Duplicate COPIES that
 *  surface afterwards are the Remove duplicates tool's job. */
export async function mergeDuplicateSeries(db, onProgress = () => {}) {
  const groups = db.prepare(`SELECT cv_id, GROUP_CONCAT(id) AS ids FROM series WHERE cv_id IS NOT NULL GROUP BY cv_id HAVING COUNT(*) > 1`).all();
  let done = 0, merged = 0;
  for (const g of groups) {
    const rows = g.ids.split(',').map((id) => getSeriesById(db, Number(id))).filter(Boolean);
    const files = (id) => db.prepare('SELECT COUNT(*) AS n FROM library_files WHERE series_id = ? AND valid = 1').get(id).n;
    rows.sort((a, b) => ((b.path ? 1 : 0) - (a.path ? 1 : 0)) || (files(b.id) - files(a.id)) || (a.id - b.id));
    const keep = rows[0];
    for (const other of rows.slice(1)) if (mergeSeriesRows(db, keep.id, other.id)) merged++;
    try { linkFilesToCv(db, keep.id, keep.cv_id); } catch { /* skip */ }
    onProgress({ done: ++done, total: groups.length, message: `${merged} merged` });
  }
  return { volumesChecked: groups.length, rowsMerged: merged };
}

// Legacy hook once used to merge monitored CV-only series into a catalog twin
// after a crawl. Now a stable no-op: download sources are resolved on demand and
// never own collection identity, so there is nothing to merge (and merging a
// series that still owns issue rows would be an FK violation). Kept so the
// crawl/update callers don't need to change. Returns 0.
export function autoLinkCvSeries() { return 0; }

// Re-pull a matched comic's volume from ComicVine: refresh its cached metadata
// (name/publisher/year/cover/CV page url) and issue list (picks up newly
// published issues), then re-link owned files. Returns the fresh issue count.
export async function refreshCvVolume(db, client, seriesId) {
  const s = getSeriesById(db, seriesId);
  if (!s || !s.cv_id) return { ok: false, reason: 'not matched to a metadata record' };
  const v = await cacheCvVolume(db, client, s.cv_id);
  linkFilesToCv(db, seriesId, v.id);
  return { ok: true, issues: (v.issues || []).length };
}

// Match one series: search CV, rank, auto-accept a clear winner.
// Returns { status: 'matched'|'ambiguous'|'none', cvId?, confidence?, candidates? }.
/** Highest issue number among a series' valid files (null when it has none) —
 *  the yardstick for the matcher's issue-count check. */
export function seriesMaxIssue(db, seriesId) {
  let max = null;
  const naming = seriesNaming(db, seriesId);
  for (const f of db.prepare('SELECT ci_number, ci_volume, name FROM library_files WHERE series_id=? AND valid=1').all(seriesId)) {
    for (const k of fileIssueKeys(f, naming)) {
      const n = parseFloat(k);
      if (Number.isFinite(n) && n > 0 && (max == null || n > max)) max = n;
    }
  }
  return max;
}

// Common titles have hundreds of ComicVine volumes and the search caps at 100
// results, so the right run can be missing outright ("Batman" 2016 never made
// the list). A year lets us ask for that year's volumes BY NAME instead — a
// filtered listing, not a search — and merge them into the candidates.
async function withYearVolumes(client, title, year, candidates) {
  if (typeof client.list !== 'function') return candidates;
  const seen = new Map(candidates.map((c) => [c.id, c]));
  try {
    const page = await client.list('volumes', {
      filter: `name:${String(title).replace(/,/g, ' ')},start_year:${year}`,
      fieldList: 'id,name,start_year,count_of_issues,publisher,image,site_detail_url,deck',
      limit: 100,
    });
    for (const r of page.results || []) { const v = normVolume(r); if (v && !seen.has(v.id)) seen.set(v.id, v); }
  } catch { /* the search results still stand */ }
  return [...seen.values()];
}

/** The series name the files themselves carry (their ComicInfo Series tag,
 *  most common value) — the real title when the row's own is wrong, e.g. a
 *  short legacy catalog row ("Jeff") that hijacked the folder of
 *  "It's Jeff Infinity Comic". Null when the files carry no tag. */
/** The start year the files themselves carry — their ComicInfo Volume tag
 *  (which taggers fill with the volume's year) or the series folder's
 *  "(YYYY)". Used alongside the tag title: a hijacking row's year is as
 *  wrong as its name ("Kun-Lun" 2015 holding "Deadly Hands of K'un-Lun" 2026). */
export function seriesFileYear(db, seriesId) {
  const row = db.prepare(`SELECT ci_volume, COUNT(*) AS n FROM library_files
    WHERE series_id = ? AND valid = 1 AND ci_volume GLOB '[12][0-9][0-9][0-9]'
    GROUP BY ci_volume ORDER BY n DESC LIMIT 1`).get(seriesId);
  if (row?.ci_volume) return String(row.ci_volume);
  const dir = db.prepare('SELECT dir FROM library_files WHERE series_id = ? AND valid = 1 LIMIT 1').get(seriesId)?.dir
    || getSeriesById(db, seriesId)?.path || '';
  const m = String(dir).match(/\(((?:19|20)\d{2})\)\s*$/);
  return m ? m[1] : null;
}

export function seriesTagTitle(db, seriesId) {
  const row = db.prepare(`SELECT ci_series, COUNT(*) AS n FROM library_files
    WHERE series_id = ? AND valid = 1 AND ci_series IS NOT NULL AND ci_series <> ''
    GROUP BY ci_series ORDER BY n DESC LIMIT 1`).get(seriesId);
  return row?.ci_series || null;
}

// Search + rank one title; when the first pass isn't a clear, right-year,
// enough-issues winner, fold in that year's volumes by name and rank again.
async function rankForTitle(client, s, title) {
  // A library with its own metadata sources searches those.
  if (s?.library_id != null && typeof client.forLibrary === 'function') client = client.forLibrary(s.library_id);
  let candidates = await client.search(title);
  let r = rankCandidates({ ...s, title }, candidates);
  const year = s.year ? extractYear(String(s.year)) : null;
  const solid = !!(r.best && r.auto && /year match/.test(r.best.reason) && !/too few/.test(r.best.reason));
  if (year && !solid) {
    candidates = await withYearVolumes(client, title, year, candidates);
    r = rankCandidates({ ...s, title }, candidates);
  }
  return r;
}

export async function matchSeriesToCv(db, client, series, { locked = 0 } = {}) {
  const s = { ...series, maxIssue: series.maxIssue ?? (series.id != null ? seriesMaxIssue(db, series.id) : null) };
  let r = await rankForTitle(client, s, s.title);
  // If the files call the series something else, try that name too and keep
  // whichever ranking produced the stronger winner.
  // If the files call the series something else, or date it differently,
  // try what THEY say and keep whichever pass produced the stronger winner.
  const alt = series.id != null ? seriesTagTitle(db, series.id) : null;
  const altYear = series.id != null ? seriesFileYear(db, series.id) : null;
  const nameDiffers = !!alt && normalizeTitle(alt) !== normalizeTitle(s.title);
  const yearDiffers = !!altYear && String(altYear) !== String(s.year ? extractYear(String(s.year)) : '');
  if (nameDiffers || yearDiffers) {
    const r2 = await rankForTitle(client, { ...s, year: altYear || s.year }, alt || s.title);
    if ((r2.best?.score ?? 0) > (r.best?.score ?? 0)) r = r2;
  }
  const { ranked, best, auto } = r;
  if (best && auto) {
    await cacheAndLink(db, client, series.id, best.cand.id, { locked });
    return { status: 'matched', cvId: best.cand.id, confidence: best.confidence };
  }
  if (best) return { status: 'ambiguous', candidates: ranked.slice(0, 5).map((r) => ({ ...r.cand, score: r.score, reason: r.reason })) };
  return { status: 'none', candidates: [] };
}

/** Tool: re-run matching for series whose files carry numbers beyond their
 *  matched volume's last issue — the signature of a same-name mini or one-shot
 *  chosen over the real run. A confident winner re-links the files; anything
 *  ambiguous is left for Fix match. The lock flag is NOT a filter: the import
 *  path locks every match it confirms, so it says nothing about intent — the
 *  files beyond the volume are the evidence. A series keeps its lock state. */
export async function rematchMismatched(db, client, onProgress = () => {}) {
  const suspects = [];
  for (const s of db.prepare('SELECT * FROM series WHERE cv_id IS NOT NULL').all()) {
    const max = seriesMaxIssue(db, s.id);
    if (max == null) continue;
    const top = db.prepare('SELECT MAX(CAST(issue_number AS REAL)) AS m FROM cv_issues WHERE cv_series_id = ?').get(s.cv_id)?.m;
    if (top != null && max > top) suspects.push({ ...s, maxIssue: max });
  }
  let done = 0, rematched = 0, unchanged = 0, ambiguous = 0;
  for (const s of suspects) {
    try {
      const r = await matchSeriesToCv(db, client, s, { locked: s.cv_locked ? 1 : 0 });
      if (r.status === 'matched') { if (r.cvId !== s.cv_id) rematched++; else unchanged++; }
      else ambiguous++;
    } catch { ambiguous++; }
    onProgress({ done: ++done, total: suspects.length, message: `${rematched} re-matched` });
  }
  return { checked: suspects.length, rematched, unchanged, ambiguous };
}

// Add a series to the collection straight from a ComicVine volume. Always a pure
// ComicVine series; a download source fills it on demand.
// `monitor` is the policy a NEW series gets; unset = the "Monitor added
// series" setting (config.defaultMonitor). An add that is really "for these
// issues" passes 'none' and picks them after.
export async function addSeriesFromCv(db, client, comicvineId, { monitor = null } = {}) {
  const policy = MONITOR_STATES.includes(monitor) ? monitor : (MONITOR_STATES.includes(config.defaultMonitor) ? config.defaultMonitor : 'all');
  const v = await cacheCvVolume(db, client, comicvineId);
  const year = v.start_year != null ? String(v.start_year) : null;

  let seriesId, outcome;
  const already = getSeriesByCvId(db, v.id);
  if (already) {
    // Re-adding a series that isn't monitored gives it the default policy; a
    // series already monitored keeps what it has, and an add for specific
    // issues ('none') leaves the policy alone (the caller picks the issues).
    if (policy !== 'none' && (already.monitor || (already.followed ? 'all' : 'none')) === 'none') setMonitor(db, already.id, policy);
    seriesId = already.id; outcome = 'existing';
  } else {
    // Always a pure ComicVine series. Download sources are resolved on demand —
    // never the collection identity — so we never adopt/merge a catalog volume
    // here (that legacy behavior misfiled comics onto fuzzy name matches).
    seriesId = createCvSeries(db, { cvId: v.id, title: v.name, publisher: v.publisher, year, coverUrl: v.image_url });
    if (policy !== 'all') setMonitor(db, seriesId, policy);
    // Every new series gets a home immediately (first comic library) — callers
    // with a specific destination (the manga lane, import auto-assign)
    // re-assign right after, which overrides this default.
    const home = defaultLibrary(db);
    if (home) { try { assignSeriesLibrary(db, seriesId, home.id); } catch { /* races a delete — boot migration re-homes */ } }
    outcome = 'created';
  }
  linkFilesToCv(db, seriesId, v.id);
  return { seriesId, outcome, cvId: v.id, title: v.name };
}

// One-time migration: convert series that "adopted"/merged a source identity
// (a catalog-URL row carrying a cv_id) into a pure ComicVine series, and demote
// the catalog row back to a plain volume (a download source, not identity).
// Owned files + synthetic CV-issue queue rows move to the CV series; the catalog
// volume keeps its crawled reader-URL issues as the source index.
// Idempotent — once run, no adopted rows remain. Returns { migrated }.
export function migrateAdoptedSeriesToCv(db) {
  const adopted = db.prepare("SELECT * FROM series WHERE cv_id IS NOT NULL AND url NOT LIKE 'cv:%'").all();
  let migrated = 0;
  for (const b of adopted) {
    const cvId = b.cv_id;
    const meta = getCvSeries(db, cvId);
    const cvSeriesId = createCvSeries(db, {
      cvId,
      title: (meta && meta.name) || b.title,
      publisher: (meta && meta.publisher) || b.publisher,
      year: (meta && meta.start_year) || b.year,
      coverUrl: (meta && meta.image_url) || b.cover_url,
    });
    if (cvSeriesId === b.id) continue; // paranoia: never merge into self
    // Owned files + synthetic CV-issue rows belong to the collection identity.
    db.prepare('UPDATE library_files SET series_id=? WHERE series_id=?').run(cvSeriesId, b.id);
    db.prepare("UPDATE issues SET series_id=? WHERE series_id=? AND (url LIKE 'cvissue:%' OR url LIKE 'cv:%')").run(cvSeriesId, b.id);
    if (b.path) setSeriesPath(db, cvSeriesId, b.path);
    setFollowed(db, cvSeriesId, true);
    // Demote the catalog row to a plain volume (keeps its reader-URL issues).
    db.prepare("UPDATE series SET cv_id=NULL, cv_locked=0, followed=0, monitor='none', monitor_from=NULL, path=NULL WHERE id=?").run(b.id);
    linkFilesToCv(db, cvSeriesId, cvId);
    migrated++;
  }
  return { migrated };
}

// Match every owned/followed series lacking a (locked) CV id, with progress.
export async function runCvMatch(db, client, { onProgress = () => {}, concurrency = 3 } = {}) {
  const list = seriesNeedingCvMatch(db);
  let done = 0, matched = 0, ambiguous = 0;
  await poolWithResource(
    list, concurrency,
    () => null,
    async (series) => {
      try {
        const r = await matchSeriesToCv(db, client, series);
        if (r.status === 'matched') matched++;
        else if (r.status === 'ambiguous') ambiguous++;
      } catch { /* leave unmatched; a later run or manual pick can retry */ }
      onProgress({ done: ++done, total: list.length, matched, ambiguous });
    },
    () => {},
  );
  // Backfill file→CV-issue linkage for every matched series — this catches
  // series matched before linkage existed and files indexed after a match.
  // Pure DB work, no API calls.
  const { filesLinked: relinked } = await relinkMatchedSeries(db);
  return { total: list.length, matched, ambiguous, relinked };
}

// Re-fetch FULL detail (dates, summary, credits, enrichment extras) for every
// issue of a matched series — the deep half of "Refresh metadata". One request
// per issue, so callers run it as a background job; a rate-limit error halts
// the sweep instead of hammering on (partial progress is kept — details are
// per-issue and idempotent).
export async function refreshAllIssueDetails(db, client, cvSeriesId, { onProgress = () => {} } = {}) {
  const { setCvIssueDetail } = await import('./db.js');
  const issues = listCvIssues(db, cvSeriesId);
  let done = 0, failed = 0;
  for (const ci of issues) {
    try {
      const d = await client.issue(ci.comicvine_id);
      setCvIssueDetail(db, ci.comicvine_id, {
        cover_date: d.cover_date, store_date: d.store_date,
        description: d.description, credits: d.credits,
        site_detail_url: d.site_detail_url, image_url: d.image_url,
        character_credits: d.character_credits, team_credits: d.team_credits,
        location_credits: d.location_credits, story_arc_credits: d.story_arc_credits,
        associated_images: d.associated_images,
        ...(d.metron !== undefined ? { metron: d.metron } : {}),
      });
    } catch (e) {
      if (e?.rateLimited) return { done, failed, total: issues.length, halted: 'rate limited' };
      failed++;
    }
    done++;
    onProgress({ done, total: issues.length });
  }
  return { done, failed, total: issues.length };
}
