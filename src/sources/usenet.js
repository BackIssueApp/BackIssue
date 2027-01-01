import { isCollectedSeries, stripEditionSuffix, collectedQueries, collectedRelease } from '../editions.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { parseIndexers, searchNewznab } from '../newznab.js';
import { resolveIndexers, indexersManaged } from '../indexerproviders.js';
import { makeNzbClient } from '../nzbclients.js';
import { loadReleaseBlacklist, normReleaseTitle, letteredNumbers } from '../db.js';
import { normalizeNumber, letteredCandidates } from '../matcher.js';
import { cbrBufferToCbz, sniffFormat, verifyArchive, readArchiveInfo } from '../archive.js';
import { findReportedPath } from '../paths.js';
import { isBookContext, findBookRelease } from './books.js';
import { epubToCbz } from '../cbzconvert.js';
import config from '../config.js';

export const COMIC_EXT = new Set(['.cbz', '.cbr', '.pdf', '.zip', '.rar', '.epub']);
const IMG_EXT = /\.(jpe?g|png|gif|webp|bmp)$/i;
// Pictures that come with a release without being its pages.
const NOT_A_PAGE = /^(?:cover|folder|front|back|poster|thumb(?:nail)?|banner|sample|proof)s?\d*\.[a-z]+$/i;
const MIN_LOOSE_PAGES = 5; // next to a book file that would not open, fewer pictures than this are not the comic

// Normalize a series name for exact comparison: lowercase, & → and, drop a
// leading "the", collapse everything non-alphanumeric. So "The Amazing
// Spider-Man" and "Amazing Spider-Man" compare equal, but "Spider-Man" and
// "Amazing Spider-Man" do NOT.
export function normalizeSeries(s) {
  return String(s || '').toLowerCase()
    .replace(/&/g, 'and')
    .replace(/^\s*the\s+/, '')
    .replace(/[^a-z0-9]+/g, '');
}

// Parse a scene release name into { series, number, year }. Comic releases look
// like "<Series> <NNN> (<Year>) (tags…)". The year is the first (YYYY), or a bare
// year right after the number ("Batman.021.2025.digital"); the issue
// number is the last bare number in the text before the year (tags and "(of N)"
// part-counts stripped first); the series is everything before that number.
// `lettered`: the lettered numbers the series has ("65.deaths"), read whole when
// the release names one; without them "065.DEATHS" is 65.
const MARKER = '9876';
export function parseReleaseName(title, lettered = null) {
  const t = String(title || '').trim();
  for (const c of letteredCandidates(t, lettered, MARKER)) {
    const p = parseReleaseName(c.text);
    if (p.number === MARKER) return { ...p, number: c.number };
  }
  const yearMatch = t.match(/\((\d{4})\)/);
  let year = yearMatch ? yearMatch[1] : null;
  const head = yearMatch ? t.slice(0, yearMatch.index) : t;
  // Drop parenthetical/bracket tags (incl. "(of 6)") and separators, but keep a
  // dot that sits BETWEEN digits so decimal issue numbers survive ("000.5" is the
  // ½ promo, "1.1" a point-one — not "5" or "1").
  let cleaned = head
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/_+/g, ' ')
    .replace(/(?<!\d)\.|\.(?!\d)/g, ' ');
  // Posts that lost their brackets ("Batman.and.Robin.021.2025.digital.…",
  // "Batman_and_Robin_021__2025___digital_…") carry the year bare, straight
  // after the number. Lift it out, and drop what follows: read as part of the
  // number it made issue "21.2025", or issue 2025.
  if (!year) {
    const bare = cleaned.match(/(\s-?\d{1,4}(?:\.\d{1,2})?)[\s.]+((?:19|20)\d{2})(?=\s|$)/);
    if (bare) {
      year = bare[2];
      cleaned = cleaned.slice(0, bare.index) + bare[1];
    }
  }
  // Capture an optional leading minus for the "-1" (Flashback) issues, but ONLY
  // when it's a standalone token — a "-" glued to a word char is a hyphenated
  // series name (X-23, Spider-Man), not a negative issue number.
  // A fraction ("Wizard 1/2") is one number, the half issue — not issue 2 of
  // a series called "Wizard 1/".
  const nums = cleaned.match(/(?<!\w)-?\d+(?:\/\d+(?![\d/])|\.\d+)?/g);
  // `marker` says what notation the number came with: 'chapter' (c001, ch. 12,
  // Chapter 5), 'volume' (v03, Vol. 1) or null for a bare number. A manga pack
  // of chapters must not file chapter 1 as volume 1.
  let number = null, series = cleaned, marker = null;
  if (nums) {
    const last = nums[nums.length - 1];
    number = normalizeNumber(last);   // "001" -> "1", "000.5" -> "0.5"
    series = cleaned.slice(0, cleaned.lastIndexOf(last));
  } else {
    // Manga forms glue the number to a chapter/volume marker ("c1044", "v03"),
    // which the standalone-number rule above deliberately skips. Take it as the
    // number — except a v-token whose digits read as a year, which is a comic
    // volume marker ("Series V1999"), not something anyone collects by number.
    const tok = cleaned.match(/(?<![a-z0-9])(c|ch|chapter|v|vol|volume)[\s.]*(\d+(?:\.\d+)?)(?!\d)/i);
    if (tok && !(/^v/i.test(tok[1]) && /^(?:19|20)\d{2}$/.test(tok[2]))) {
      number = normalizeNumber(tok[2]);
      series = cleaned.slice(0, tok.index);
      marker = /^c/i.test(tok[1]) ? 'chapter' : 'volume';
    }
  }
  // A marker word left dangling at the series tail ("naruto ch", "vagabond vol",
  // "frieren … - chapter") is part of the number's notation, not the name.
  const tail = number != null && series.match(/[\s._-]*(c|ch|chapter|v|vol|volume)[\s.]*$/i);
  if (tail) marker = /^c/i.test(tail[1]) ? 'chapter' : 'volume';
  series = series.replace(/[\s._-]*(?:c|ch|chapter|v|vol|volume)[\s.]*$/i, '');
  // An INLINE volume marker with its number ("Stumptown v3", "Batman Vol 2") is
  // a release-naming convention where vN identifies the VOLUME, distinct from
  // the issue number already extracted — strip it so the series matches its
  // catalog name. Anchored to a leading separator so a hyphenated name (X-23),
  // or a name that merely starts with "v", is never touched, and requires the
  // trailing digits so it only fires on the vN form (the marker-word-only case
  // is handled just above).
  series = series.replace(/[\s._-]+v(?:ol(?:ume)?)?\.?\s*\d+\s*$/i, '');
  return { series: series.trim(), number, year, marker };
}

// Score a release against the wanted issue, or return null if it's the wrong
// comic. The series must match EXACTLY (this is what stops a "Spider-Man" search
// grabbing "Amazing Spider-Man …"), and the issue number must match. The year
// tells volumes of the same name apart; see yearScore.
const yearOf = (v) => { const m = String(v ?? '').match(/\d{4}/); return m ? Number(m[0]) : null; };

// What a release's year says about the wanted issue: points to add, or null
// when it belongs to another volume of the same name. A release is tagged with
// the issue's own year or, less often, the volume's start year.
//  - No year on the release: it can't tell, so it neither gains nor loses.
//  - The issue's date is known (target.issueYear): any other year is another
//    volume. One year either side is allowed, as cover and on-sale dates differ.
//  - Only the start year is known: a later year may simply be a long run, so it
//    ranks lower; a year before the volume began can't be this volume.
export function yearScore(releaseYear, target) {
  const rel = yearOf(releaseYear), start = yearOf(target?.year), issue = yearOf(target?.issueYear);
  if (!rel || (!start && !issue)) return 0;
  if (rel === issue || rel === start) return 20;
  if (issue && Math.abs(rel - issue) <= 1) return 10;
  if (issue) return null;
  return rel < start - 1 ? null : -10;
}

export function scoreRelease(title, target) {
  const wantNum = normalizeNumber(target.number);
  // "Foo 065.DEATHS" is not issue 65 when the series has both.
  const p = parseReleaseName(title, new Set([...(target.lettered || []), ...(/^\d.*[a-z]$/.test(wantNum) ? [wantNum] : [])]));
  // The release's series must exactly match the wanted series OR any of its
  // aliases (indexers name a volume differently — "2000 AD" vs "2000AD"). Exact
  // match on the normalized name is what stops "Spider-Man" grabbing "Amazing
  // Spider-Man …".
  const accepted = (target.names && target.names.length ? target.names : [target.series]).map(normalizeSeries).filter(Boolean);
  // A collection's release may carry the edition word the volume name lacks
  // ("Batman Secret Files TPB" for the volume "Batman Secret Files").
  const relSeries = normalizeSeries(p.series);
  const relBare = target.collected ? normalizeSeries(stripEditionSuffix(p.series)) : relSeries;
  if (!accepted.includes(relSeries) && !accepted.includes(relBare)) return null;
  // A single issue is not a collection. When the wanted run is not itself a
  // collected edition, a release that announces one carries a VOLUME number
  // where an issue number would be — so it would score identically to the
  // issue and, once grabbed, file a whole trade under it. Manual search still
  // lists these: a null score orders them last rather than hiding them.
  if (!target.collected && collectedRelease(title, target.names?.length ? target.names : [target.series])) return null;
  // Both sides are normalized, so ½ / 1/2 / 0.5 / 000.5 all compare equal.
  if (wantNum !== '') {
    if (p.number == null) {
      // A collection posted without a number is its first (or only) volume.
      if (!(target.collected && wantNum === '1')) return null;
    } else if (normalizeNumber(p.number) !== wantNum) return null;
  }
  const byYear = yearScore(p.year, target);
  return byYear == null ? null : 100 + byYear;
}

// Boolean form: does this release match the wanted series + issue number?
export function matchesIssue(title, series, number) {
  return scoreRelease(title, { series, number }) != null;
}

// Fake/malware releases on indexers are typically tiny (a KB-scale exe or scam
// text with a comic-shaped name and inflated seeders). No real comic is under a
// megabyte, so auto-grab refuses anything smaller. Unknown size (0/absent) is NOT
// rejected — many indexers omit it, and unknown ≠ fake.
export const MIN_RELEASE_BYTES = 1024 * 1024;
// The release link of a search result, whichever field it came in. Torrent
// results carry downloadUrl and usenet results nzbUrl; an API caller sending
// one shape to both sources otherwise reached the client with no URL at all
// (SABnzbd answers {"status":false,"nzo_ids":[]}, which says nothing).
export function releaseLink(candidate) {
  const link = candidate?.downloadUrl || candidate?.nzbUrl || candidate?.link;
  if (!link) throw new Error('the result has no download link (downloadUrl or nzbUrl)');
  return String(link);
}

export function suspiciouslySmall(size) {
  return Number(size) > 0 && Number(size) < MIN_RELEASE_BYTES;
}

// The zero-padded issue token, or '' for fractional/special numbers (query stays
// broad and the strict matcher filters). A negative "-1" issue is searchable as
// a literal token (releases name it "-1", not "-001"), so it keeps its sign and
// isn't padded — without it the query would fall back to the bare series name
// and never surface the issue.
/** Queries for an automatic search of one issue under one series name: the
 *  padded-number form for a regular run; for a collected edition the bare name
 *  (plus "v02"-style for later volumes) — collections are never posted as
 *  "Series TPB 001". Manga adds the chapter form. */
export function autoQueries(name, ctx) {
  // Indexers match "/" and ":" literally, and release names never carry them:
  // "Batman/Superman: World's Finest 001" finds nothing. Ask for the name as it
  // is, then with those as spaces.
  const spaced = String(name || '').replace(/[/:]+/g, ' ').replace(/\s+/g, ' ').trim();
  return [...new Set([name, spaced].flatMap((n) => queriesForName(n, ctx)))];
}

function queriesForName(name, ctx) {
  if (isCollectedSeries({ kind: ctx.cv?.metron_series_type, title: ctx.seriesTitle, names: ctx.seriesNames })) {
    return collectedQueries(name, ctx.issue, normalizeNumber);
  }
  const token = issueToken(ctx.issue);
  const out = [[name, token].filter(Boolean).join(' ').trim()];
  // "065 DEATHS" first, then the bare name as for any other special number.
  const special = normalizeNumber(ctx.issue?.issue_number).match(/^(\d+)(\.?)([a-z]+)$/);
  if (special) out.unshift(`${name} ${special[1].padStart(3, '0')}${special[2] ? ' ' : ''}${special[3].toUpperCase()}`);
  if (ctx.series?.type === 'manga' && token) out.push(`${name} c${token}`);
  return out.filter(Boolean);
}

/** The scoring target for an automatic search — flags collections so the
 *  matcher accepts release names without an issue number. */
export function autoTarget(ctx, names) {
  const collected = isCollectedSeries({ kind: ctx.cv?.metron_series_type, title: ctx.seriesTitle, names });
  // A trade or a manga volume is reprinted and translated years after the date
  // the catalog holds, so only a comic issue's own date can rule a release out.
  const dated = !collected && ctx.series?.type !== 'manga';
  return {
    series: ctx.seriesTitle, names, number: ctx.issue?.issue_number, year: ctx.seriesYear,
    issueYear: dated ? (ctx.issue?.cover_date || ctx.issue?.store_date || null) : null,
    collected,
    lettered: ctx.lettered ?? (ctx.db && ctx.series?.cv_id ? letteredNumbers(ctx.db, ctx.series.cv_id) : null),
  };
}

export function issueToken(issue) {
  const norm = normalizeNumber(issue?.issue_number);
  if (/^\d+$/.test(norm)) return norm.padStart(3, '0');
  if (/^-\d+$/.test(norm)) return norm; // "-1" stays "-1"
  return '';
}

export function buildQuery(ctx) {
  return [ctx.seriesTitle, issueToken(ctx.issue)].filter(Boolean).join(' ').trim();
}

// The scoring target for a manual search (series + all aliases + wanted number
// + volume year). Used to rank/label results across every source.
export function manualTarget(ctx) {
  const names = (ctx.seriesNames && ctx.seriesNames.length) ? ctx.seriesNames : [ctx.seriesTitle].filter(Boolean);
  return autoTarget(ctx, names); // a collected edition is flagged here too, so a numberless result can match
}

// Search queries for a manual search: the user's free-text query verbatim if
// given, otherwise the automatic queries for each known volume name ("<name>
// <padded-token>" for a run, the bare name for a collected edition). Sources
// whose site uses a different number form build their own.
export function manualQueries(ctx) {
  const q = String(ctx.query || '').trim();
  if (q) return [q];
  const names = (ctx.seriesNames && ctx.seriesNames.length) ? ctx.seriesNames : [ctx.seriesTitle].filter(Boolean);
  return [...new Set(names.flatMap((n) => autoQueries(n, ctx)))].filter(Boolean);
}

// Recursively list every file under a directory (the client may extract into
// nested subfolders). Folders that can't be read are left out, and added to
// `unread` when the caller wants to know.
export async function walkFiles(dir, unread = []) {
  const out = [];
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { unread.push(dir); return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await walkFiles(full, unread));
    else out.push(full);
  }
  return out;
}

// Find the finished comic in the client's completed download. `srcPath` may be a
// folder (usenet, multi-file torrents) or a single file (single-file torrents).
// Returns { buffer|srcPath, format }. A .cbr is converted to CBZ in memory; a
// release of loose page images (no archive at all) is packed into a CBZ so it
// imports and tags like any other. `keepRar`: hand a readable .cbr over as it
// is (its library keeps metadata beside the file and never rewrites it).
async function importCompleted(srcPath, name, { keepRar = false } = {}) {
  // The client may report a name we can't see, typically a non-ASCII one
  // ("Blüdwire") mangled across a network mount. Take the file or folder that
  // is plainly the same one, never whatever else is in the shared folder.
  const root = await findReportedPath(srcPath, name) || srcPath;
  const st = await fs.stat(root).catch(() => null);
  const files = !st ? [] : st.isFile() ? [root] : await walkFiles(root);
  if (!files.length) throw new Error(`can't read completed download ${srcPath} for "${name}"`);

  // Every plausible comic, best-first: real comic extensions before generic
  // archive ones (a leftover .rar part must never shadow the extracted comic),
  // then larger files first within a tier (the comic dwarfs samples/leftovers).
  // An EPUB comes last: it only imports by being converted.
  const TIER = { '.cbz': 0, '.cbr': 0, '.pdf': 0, '.zip': 1, '.rar': 1, '.epub': 2 };
  const candidates = files.filter((f) => COMIC_EXT.has(path.extname(f).toLowerCase()));
  const size = new Map();
  for (const c of candidates) size.set(c, (await fs.stat(c).catch(() => null))?.size ?? 0);
  candidates.sort((a, b) =>
    (TIER[path.extname(a).toLowerCase()] - TIER[path.extname(b).toLowerCase()]) || (size.get(b) - size.get(a)));

  // Try candidates in order — a damaged or mislabeled extra file sitting next to
  // the real comic must not fail the import. The format comes from the file's
  // BYTES, not its extension (a ZIP posted as ".cbr" fed to the RAR extractor is
  // a guaranteed "damaged archive" error).
  let lastErr = null, unchecked = null; // unchecked: too large to look inside, so only when nothing else will do
  for (const [ci, comic] of candidates.entries()) {
    try {
      const ext = path.extname(comic).toLowerCase();
      // A comics library has no use for an EPUB as such, and under a .cbz name
      // it would be a lie, so it imports as a CBZ of its pages or not at all.
      if (ext === '.epub') {
        if (!config.convertToCbz) throw new Error('EPUB download not imported: converting downloads to CBZ is turned off in Settings');
        const c = await epubToCbz(await fs.readFile(comic));
        if (!c.buffer) throw new Error(`EPUB could not be converted to CBZ: ${c.reason}`);
        return { buffer: c.buffer, srcPath: comic, format: 'cbz' }; // srcPath: the original name, for "Rename downloads" off
      }
      const fmt = (await sniffFormat(comic))
        ?? (ext === '.pdf' ? 'pdf' : (ext === '.cbz' || ext === '.zip') ? 'cbz' : 'cbr');
      if (fmt === 'pdf') return { srcPath: comic, format: 'pdf' };
      if (fmt === 'cbz') return { srcPath: comic, format: 'cbz' };
      // (An archive around another one is unwrapped below.)
      if (keepRar && (await readArchiveInfo(comic)).pageCount !== 0) {
        const check = await verifyArchive(comic); // unpacks every page, as converting would
        if (!check.ok) throw new Error(check.error);
        if (check.skipped) { unchecked ??= { srcPath: comic, format: 'cbr' }; continue; }
        return { srcPath: comic, format: 'cbr', verified: true };
      }
      // RAR → convert to CBZ so it can be tagged uniformly
      try { return { buffer: await cbrBufferToCbz(await fs.readFile(comic)), format: 'cbz' }; }
      catch (e) {
        // Too large to unpack here: file it as the .cbr it is.
        if (/too large to convert/i.test(String(e?.message))) { unchecked ??= { srcPath: comic, format: 'cbr' }; continue; }
        throw e;
      }
    } catch (e) {
      lastErr = e;
      console.warn(`usenet import: "${path.basename(comic)}" unusable (${e?.message || e})${ci < candidates.length - 1 ? ' — trying the next candidate' : ' — no other candidates'}`);
    }
  }

  if (unchecked) return unchecked;

  // No (usable) archive — some releases are just the loose page images. Pack
  // them into a CBZ, renamed to a zero-padded index (natural-sorted) so readers
  // show them in order regardless of the original file names.
  const images = files.filter((f) => IMG_EXT.test(f))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true, sensitivity: 'base' }));
  // A lone cover or a sample beside a book that would not open is not a comic:
  // filing it would mark the issue as owned.
  const pages = images.filter((f) => !NOT_A_PAGE.test(path.basename(f))).length;
  // Beside an EPUB, pictures are previews of it, however many there are.
  const book = candidates.some((f) => /\.epub$/i.test(f));
  if (!book && pages >= (candidates.length ? MIN_LOOSE_PAGES : 1)) {
    const zip = new JSZip();
    let n = 0;
    for (const img of images) zip.file(String(++n).padStart(3, '0') + path.extname(img).toLowerCase(), await fs.readFile(img));
    return { buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }), format: 'cbz' };
  }

  throw lastErr || new Error(`no comic archive or page images found in ${srcPath} for "${name}"`);
}

// Deferred download source: usenet via Newznab indexers + SABnzbd/NZBGet.
// "Deferred" means grab() hands the NZB to the download client and returns
// immediately; the background monitor (src/downloadmonitor.js) polls the client
// by category, and calls importCompleted() to finish the job when it's done.
// Releases that previously failed to download — a broken post is very likely
// to fail again on retry, so the search skips it and lets the next-best win.
// Best-effort: if the blacklist can't load, search unfiltered rather than fail.
function blockedFor(ctx) {
  let blocked = { guids: new Set(), titles: new Set() };
  if (ctx.db) {
    try { blocked = loadReleaseBlacklist(ctx.db, 'usenet'); }
    catch (e) { console.warn('usenet: blacklist load failed —', e?.stack || e?.message || e); }
  }
  return (r) => (r.guid && blocked.guids.has(r.guid)) || blocked.titles.has(normReleaseTitle(r.title));
}

export const usenet = {
  id: 'usenet',
  label: 'usenet',
  kind: 'deferred',
  // Indexers may come from the manual list OR from a provider plugin (e.g.
  // Prowlarr), so a managing provider counts as "has indexers" here.
  isEnabled: (config) => !!config?.usenetEnabled
    && (parseIndexers(config.newznabIndexers).length > 0 || indexersManaged(config))
    && !!(config.nzbClientHost || config.nzbClientUrl),

  async find(ctx) {
    const indexers = await resolveIndexers(ctx.config, 'newznab');
    if (!indexers.length) return null;
    const isBlocked = blockedFor(ctx);
    // A book or audiobook: its own queries, categories and matcher (books.js).
    if (isBookContext(ctx)) {
      const best = await findBookRelease(ctx, (q, cat) => searchNewznab(indexers, q, { cat }), { urlOf: (r) => r.nzbUrl, isBlocked });
      return best ? { source: 'usenet', ...best } : null;
    }
    // Search under every known name for this volume (title + CV/user aliases), so
    // an indexer that lists it as "2000AD" is found even though CV says "2000 AD".
    const names = (ctx.seriesNames && ctx.seriesNames.length) ? ctx.seriesNames : [ctx.seriesTitle];
    const byUrl = new Map();
    for (const name of names) {
      // Regular run: "<name> 001" (+ "c001" for manga); collected edition: the
      // bare name (+ "v02" for a later volume) — see autoQueries.
      const queries = autoQueries(name, ctx);
      for (const query of queries) {
        if (!query) continue;
        const results = await searchNewznab(indexers, query, {});
        for (const r of results) if (r.nzbUrl && !byUrl.has(r.nzbUrl)) byUrl.set(r.nzbUrl, r);
      }
    }
    const target = autoTarget(ctx, names);
    // Keep only true matches (series matches any alias + number) that aren't
    // suspiciously small (fake-release guard), then prefer the best year. Larger
    // files sort first within a score (searchNewznab order).
    const scored = [...byUrl.values()]
      .filter((r) => !suspiciouslySmall(r.size) && !isBlocked(r))
      .map((r) => ({ r, score: scoreRelease(r.title, target) }))
      .filter((x) => x.score != null)
      .sort((a, b) => b.score - a.score);
    const best = scored[0]?.r;
    return best ? { source: 'usenet', ...best } : null;
  },

  // Send the NZB to the client under our category and return the client's id so
  // the monitor can match it later. Does not wait for the download.
  async grab(candidate, ctx) {
    const link = releaseLink(candidate);
    const client = makeNzbClient(ctx.config, {});
    const downloadId = await client.add(link, { name: candidate.title, category: ctx.config.nzbCategory });
    return { downloadId, client: ctx.config.nzbClient, category: ctx.config.nzbCategory, title: candidate.title, releaseGuid: candidate.guid || null };
  },

  // Multi-result manual search (for the source-search modal). Returns a list of
  // candidates the user can pick from — broad (no strict score filter), so the
  // user sees options the auto-matcher would reject; score is a ranking hint.
  async manualSearch(ctx) {
    const indexers = await resolveIndexers(ctx.config, 'newznab');
    if (!indexers.length) return { results: [] };
    const queries = manualQueries(ctx);
    const target = manualTarget(ctx);
    const byUrl = new Map();
    for (const q of queries) {
      for (const r of await searchNewznab(indexers, q, {})) if (r.nzbUrl && !byUrl.has(r.nzbUrl)) byUrl.set(r.nzbUrl, r);
    }
    const results = [...byUrl.values()]
      .filter((r) => !suspiciouslySmall(r.size))
      .map((r) => ({ source: 'usenet', nzbUrl: r.nzbUrl, title: r.title, size: r.size, meta: r.indexer || 'indexer', score: scoreRelease(r.title, target) }));
    return { results, searched: queries };
  },
};

export { importCompleted };
