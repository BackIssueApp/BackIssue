import fs from 'node:fs/promises';
import path from 'node:path';
import { issueNumberFromTitle } from './matcher.js';
import { seriesTitleCandidates } from './db.js';
import { scoreMatch, normalizeNumber, normalizeTitle, extractYear } from './matcher.js';
import { detectEdition } from './editions.js';
import { readArchiveInfo } from './archive.js';

// Exported so prune paths can scope themselves to the files this scan walks
// (never deleting index rows other indexers — e.g. an ebook plugin — own).
export const COMIC_RE = /\.(cbz|cbr)$/i;
const RANK = { high: 3, medium: 2, low: 1, none: 0 };

// Edition-aware match key so Annual/TPB/Special #1 never collide with regular
// #1: editions are namespaced by type ("annual:1"), regular issues are the bare
// normalized number ("1"). Issues with no parseable number/edition (e.g. a
// collected edition titled "... TPB 1 (Part 1)") fall back to a title slug
// ("name:...") so they're still tracked instead of being silently dropped.
export function issueKey(title, number) {
  const ed = detectEdition(title);
  if (ed) return ed.type.toLowerCase() + ':' + normalizeNumber(ed.num != null ? ed.num : number);
  const n = normalizeNumber(number);
  if (n) return n;
  const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return slug ? 'name:' + slug : '';
}

// Parse the issue number out of a comic filename. Handles "Series V1999 #001",
// trailing numbers, and the unicode fractions our naming uses for half issues.
// A volume marker with its number — "Vol. 3", "Volume 01", "v2", "V1999" —
// names the volume, never the issue. Only with digits right after the marker,
// so a series name like "V for Vendetta" is never touched.
const VOLUME_MARK_RE = /(?<![A-Za-z0-9])v(?:ol(?:ume)?)?\.?\s*\d+(?![A-Za-z0-9])/gi;
// An explicit issue marker — "Issue 002", "No. 12", "Iss 7", "Issue #3" — IS
// the issue number, the way "#3" is, whatever other numbers the name carries.
const ISSUE_MARK_RE = /(?<![A-Za-z0-9])(?:issue|iss|no)\.?\s*#?\s*(\d+(?:\.\d+)?)(?![A-Za-z0-9])/i;
const stripTags = (s) => s.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');

// The filename without the series title it starts with. A title can hold a
// number of its own ("Kaiju No. 8", "20th Century Boys"), and that number is
// never the issue. Punctuation, case and accents may differ; a "#" may not be
// skipped, so "Foo #1" in a series called "Foo 1" keeps its issue.
// Release tags in front ("[Group] Series 003") are skipped.
export const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '');
export function withoutSeriesTitle(name, titles = []) {
  const text = fold(name).replace(/^\s*(?:(?:\[[^\]]*\]|\([^)]*\))\s*)+(?=\S)/, '');
  const wanted = [...new Set(titles.filter(Boolean).map((t) => fold(t).replace(/\s*\((?:19|20)\d{2}\)\s*$/, '')))]
    .sort((a, b) => b.length - a.length);
  for (const t of wanted) {
    const words = t.match(/[\p{L}\p{N}]+/gu);
    if (!words) continue;
    const gap = t.includes('#') ? '[^\\p{L}\\p{N}]*' : '[^\\p{L}\\p{N}#]*';
    // "Avengers 1.5" is not "Avengers 1" with more behind it; "Kaiju.No.8.003" is.
    const decimal = /\d$/.test(words.at(-1)) ? (text.includes(' ') ? '|\\.\\d{1,2}(?!\\d)' : '|\\.(?:\\d|[1-9]\\d)(?!\\d)') : '';
    const m = text.match(new RegExp(`^[^\\p{L}\\p{N}#]*${words.join(gap)}(?![\\p{L}\\p{N}]${decimal})`, 'iu'));
    if (m) return text.slice(m[0].length);
  }
  return null;
}

// "c001-007", "Ch. 1 to 7": the chapters a volume collects.
export const withoutChapterRanges = (s) => String(s).replace(/(?<![A-Za-z0-9])(?:c|ch|chapters?)\.?\s*[\d.]+\s*(?:[-–—&+,]|to|thru|through|and)\s*(?:c|ch|chapter)?\.?\s*\d[\d.]*/gi, ' ');

// `titles` are the names the file's series goes by. With them, a number inside
// the title is not read as the issue; a file named only after its series has
// no number at all (unless the whole name is a number: "52.cbz").
// `manga`: the file is a volume, so "Vol. 3" is its number unless another
// number stands beside it ("v01 c003" is a chapter).
export function parseIssueFromFilename(name, { titles = [], manga = false } = {}) {
  const full = String(name).replace(/\.(cbz|cbr|pdf|zip|rar)$/i, '')
    .replace(/(?<![A-Za-z0-9])c2c(?![A-Za-z0-9])/gi, ''); // "cover to cover", a scan tag
  const rest = withoutSeriesTitle(full, titles);
  if (rest != null && !/[\d½¼¾]/.test(stripTags(rest)) && !/#\s*[\d½¼¾]/.test(rest)) return /^\s*\d+\s*$/.test(stripTags(full)) ? stripTags(full).trim() : null;
  // "002 - Part #1": the story part is not the issue, unless it is all there is.
  const all = rest ?? full;
  const partless = all.replace(/(?<![A-Za-z0-9])(?:part|pt)\.?\s*#\s*\d+(?:\s*of\s*\d+)?/gi, ' ');
  const raw = /\d/.test(stripTags(partless).replace(/(?:19|20)\d{2}/g, '')) ? partless : all;
  if (manga && !raw.includes('#')) {
    // One chapter, also in brackets: "v01 (Chapter 030)". "v01 (c001-007)" is a whole volume.
    const text = withoutChapterRanges(raw);
    if (text !== raw && !/\d/.test(stripTags(text))) return null;
    const one = text.match(/(?<![A-Za-z0-9])(?:c|ch|chapter)\.?\s*(\d+(?:\.\d+)?)(?![A-Za-z0-9])/i);
    if (one) return one[1];
    const vol = stripTags(text).match(/^(.*)(?<![A-Za-z0-9])v(?:ol(?:ume)?)?\.?\s*(\d{1,3}(?:\.\d+)?)(?![A-Za-z0-9])(.*)$/i);
    const chapter = vol && (rest != null ? /\d/ : /^\s*\d+(?:\.\d+)?[\s_–—-]*$/).test(vol[1]);
    if (vol && !chapter && !/\d/.test(vol[3])) return vol[2];
  }
  if (/#\s*1\/2(?!\d)/.test(raw)) return '½';
  const uni = raw.match(/#\s*(½|¼|¾)/);
  if (uni) return uni[1];
  // "Series (2024) Volume 01 Issue 002": the issue is named outright, and the
  // volume marker must not be mistaken for it. The marker is dropped before
  // any number is read — unless it is the only number there is (a trade named
  // "Series Vol. 3" is still volume 3).
  // A "#3" beats it: "Kaiju No. 8 #003" is issue 3.
  // Not when another number stands before it, though: "002 (2016) - Part #1" is
  // issue 2. That is left to the rules further down.
  const hash = raw.match(/^([^#]*)#\s*\d/);
  const numbered = hash && /\d/.test(stripTags(hash[1]).replace(VOLUME_MARK_RE, ' '))
    && (rest != null || /\((?:19|20)\d{2}\)/.test(hash[1]));
  // Behind the title, "No. 2" is as clear as "Issue 2".
  const explicit = stripTags(raw).match(rest != null ? ISSUE_MARK_RE : /(?<![A-Za-z0-9])(?:issue|iss)\.?\s*#?\s*(\d+(?:\.\d+)?)(?![A-Za-z0-9])/i)
    || (!numbered && stripTags(raw).match(/#\s*(\d+(?:\.\d+)?)/)) || stripTags(raw).match(ISSUE_MARK_RE);
  if (explicit) return explicit[1];
  const unmarked = raw.replace(VOLUME_MARK_RE, ' ');
  const base = /\d/.test(stripTags(unmarked).replace(/(?:19|20)\d{2}/g, '')) || !/\d/.test(stripTags(raw)) ? unmarked : raw;
  // Scene-style filename: "Series NNN (year) (tags)". Cut at the (year), drop
  // parenthetical/bracket tags, keep a dot BETWEEN digits (so "000.5" survives as
  // the ½ promo, "1.1" as a point-one), then take the last non-year number.
  const yearMatch = base.match(/\((?:19|20)\d{2}\)/);
  const head = yearMatch ? base.slice(0, yearMatch.index) : base;
  // An explicit "#23" IS the issue number, whatever numbers come after it. A
  // story part or chapter ("… #23 - The Straw Man, Part 5 …") otherwise wins
  // simply by being last, and the file lands as issue 5.
  const hashed = head.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').match(/#\s*(\d+(?:\.\d+)?)/);
  if (hashed) return hashed[1];
  const cleaned = head
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/_+/g, ' ')
    // Same trap without the hash: "Series 023 - Part 5" must not read as 5.
    // Only these counter words are dropped — a bare trailing number is still
    // the issue, which is how most scene filenames are written.
    .replace(/\b(?:part|pt|chapter|ch)\b\s*\.?\s*\d+(?:\.\d+)?/gi, ' ')
    .replace(/(?<!\d)\.|\.(?!\d)/g, ' ');
  const nums = cleaned.match(/\d+(?:\.\d+)?/g);
  if (nums) {
    const nonYear = nums.filter((n) => !/^(?:19|20)\d{2}$/.test(n));
    if (nonYear.length) return nonYear[nonYear.length - 1];
  }
  // "Series (2016) 012 (Digital) (Group)": nothing before the year, so the
  // issue is the first standalone number AFTER it (tags stripped; a token glued
  // to letters like "44p" or "c2c" isn't a number, and a letter suffix "001a"
  // is dropped the same way the head path drops it).
  if (yearMatch) {
    const tail = base.slice(yearMatch.index + yearMatch[0].length)
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/_+/g, ' ')
      .replace(/(?<!\d)\.|\.(?!\d)/g, ' ');
    const re = /(?<![A-Za-z0-9])(#?)(\d+(?:\.\d+)?)([A-Za-z]?)(?![A-Za-z0-9])/g;
    let m;
    while ((m = re.exec(tail))) {
      const [, hash, num, suffix] = m;
      if (/^(?:19|20)\d{2}$/.test(num)) continue;
      // A bare digit+letter token ("44p", "2c") is a page count or tag; a
      // zero-padded or #-prefixed one ("001a", "#1a") is an issue with a variant letter.
      if (suffix && !hash && !/^0\d/.test(num)) continue;
      return num;
    }
  }
  return issueNumberFromTitle(base);
}

// A folder whose name is nothing but a volume marker — "v2004", "V2",
// "Vol. 3 (1999)", "Volume 12" — signals a three-level Publisher/Series/Volume
// layout (Mylar-style). Requires digits right after the marker so real series
// names ("V for Vendetta") never match.
const VOLUME_DIR_RE = /^v(?:ol(?:ume)?)?[.\s]*\d+\s*(?:\((?:19|20)\d{2}\))?$/i;

// Series name + publisher for a series-level folder. Normally the folder IS the
// series (name = folder, publisher = parent); when the folder is only a volume
// marker, the series name comes from the parent and the publisher from the
// grandparent, with the volume's year kept in the name ("X-Men (2004)") so
// matching can rank the right ComicVine volume. The folder itself stays the
// series dir — each volume folder maps to its own ComicVine volume.
export function seriesIdentityFromDir(dir) {
  const base = path.basename(dir);
  if (VOLUME_DIR_RE.test(base)) {
    const parent = path.dirname(dir);
    const title = path.basename(parent);
    const year = extractYear(base);
    const seriesName = year && !extractYear(title) ? `${title} (${year})` : title;
    return { seriesName, publisher: path.basename(path.dirname(parent)) };
  }
  return { seriesName: base, publisher: path.basename(path.dirname(dir)) };
}

// Group comic files by their immediate parent (the series folder). The series
// name is the folder name and the publisher is the parent folder (see
// seriesIdentityFromDir for the volume-subfolder layout).
export function groupSeries(files, seriesFolders = []) {
  const byDir = new Map();
  for (const f of files) {
    let g = byDir.get(f.dir);
    if (!g) {
      g = { ...seriesIdentityFromDir(f.dir), dir: f.dir, present: new Set() };
      byDir.set(f.dir, g);
    }
    const base = f.name.replace(/\.(cbz|cbr|pdf)$/i, '');
    const key = issueKey(base, parseIssueFromFilename(f.name, { titles: [g.seriesName] }));
    if (key !== '') g.present.add(key); // skip files with no usable number/edition
  }
  // Include series folders that had no comic files at all, so an empty folder is
  // reported as "all missing" rather than silently omitted.
  for (const d of seriesFolders) {
    if (!byDir.has(d)) byDir.set(d, { ...seriesIdentityFromDir(d), dir: d, present: new Set() });
  }
  return [...byDir.values()];
}

// Embedded metadata for an import folder: read ComicInfo.xml from the first few
// CBZ files. A tagged library (Mylar, ComicTagger, Kapowarr) carries the
// authoritative series/publisher — and usually the volume start year in
// <Volume> — which beats guessing from folder names. Only CBZs are opened (a
// central-directory read costs ~KB); CBRs are skipped because RAR needs the
// whole file in memory, which a scan of hundreds of folders can't afford.
export async function importMetaForFolder(filePaths, { readInfo = readArchiveInfo, maxTries = 3 } = {}) {
  const cbzs = filePaths.filter((p) => /\.(cbz|zip)$/i.test(p)).slice(0, maxTries);
  for (const p of cbzs) {
    try {
      const ci = (await readInfo(p))?.comicInfo;
      if (!ci?.series) continue; // untagged or corrupt — try the next file
      const volYear = /^(?:19|20)\d{2}$/.test(String(ci.volume || '').trim()) ? String(ci.volume).trim() : null;
      // ComicRack's Manga tag ("Yes" / "YesAndRightToLeft") types the series.
      const type = /^yes/i.test(String(ci.manga || '').trim()) ? 'manga' : null;
      return { series: ci.series, year: volYear, publisher: ci.publisher || null, type, ...comicVineIds(ci) };
    } catch { /* unreadable file — try the next */ }
  }
  return null;
}

// ComicVine ids left behind by taggers — an exact identity, better than any
// name search. The Web tag is the CV detail URL (4050-… volume, 4000-… issue);
// Notes carries the issue id as ComicTagger's "[CVDB123]" or Mylar/Kapowarr's
// "Issue ID 123". Returns { cvVolumeId?, cvIssueId? } (numbers, or absent).
export function comicVineIds(ci) {
  const out = {};
  const web = String(ci.web || '');
  const volM = web.match(/\/4050-(\d+)/);
  if (volM) out.cvVolumeId = Number(volM[1]);
  const issM = web.match(/\/4000-(\d+)/);
  if (issM) out.cvIssueId = Number(issM[1]);
  if (!out.cvIssueId) {
    const notes = String(ci.notes || '');
    const m = notes.match(/\[CVDB\s*(\d+)\]/i) || notes.match(/\bIssue\s*ID\s*[:#]?\s*(\d+)/i);
    if (m) out.cvIssueId = Number(m[1]);
  }
  return out;
}

// Recursively collect comic archives under dir. Unreadable/permission-denied
// folders are skipped, not fatal — but listed on the result's `failedDirs`, so
// a caller that prunes "files not seen" can leave those subtrees alone (a
// transient share error is not a deletion).
export async function findComicFiles(dir) {
  const out = [];
  out.failedDirs = [];
  async function walk(d) {
    let entries;
    try { entries = await fs.readdir(d, { withFileTypes: true }); }
    catch { out.failedDirs.push(d); return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (COMIC_RE.test(e.name)) out.push({ path: p, dir: d, name: e.name });
    }
  }
  await walk(dir);
  return out;
}

// Best catalog series for a scanned folder name (local catalog only, no network).
// `memo` (optional Map) caches the candidate list per search word for a scan.
export function matchCatalogSeries(db, name, year, memo = null) {
  const word = normalizeTitle(name).split(' ')[0];
  if (!word) return null;
  let best = null;
  const k = `w:${word}`;
  let candidates = memo?.get(k);
  if (!candidates) { candidates = seriesTitleCandidates(db, word); memo?.set(k, candidates); }
  for (const c of candidates) {
    const { confidence } = scoreMatch({ name, year }, c.title);
    if (!best || RANK[confidence] > RANK[best.confidence]) best = { seriesId: c.id, title: c.title, confidence };
  }
  return best && RANK[best.confidence] >= RANK.low ? best : null;
}

