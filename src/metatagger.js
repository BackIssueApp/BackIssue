import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { getCvIssue, getCvSeries, setCvIssueDetail, getLibraryFile, moveLibraryFile } from './db.js';
import { logWarn } from './logstore.js';
import { convertCbrToCbz, sidecarPath, tempNameFor } from './archive.js';
import { keepPacked } from './zipread.js';
import { writeComicInfoInPlace, withFileLock } from './cbzTag.js';
import { normalizeNumber } from './matcher.js';
import { isMintedId } from './metron.js';
import { BUILTIN_CATALOG_RANGES } from './db.js';
import config from './config.js';

// Native metadata tagger: builds a standard ComicInfo.xml from our cached
// ComicVine data and writes it into the CBZ. Replaces ComicTagger — matching is
// already solved (library files carry cv_issue_id), so tagging is just data.

// Tagging reads the cached record through whichever metadata sources are in
// use (the hosted service included), so it needs no key of its own.
export function taggingEnabled() {
  return config.tagOnDownload === 'on';
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

// ComicVine descriptions are HTML; ComicInfo Summary is plain text.
export function stripHtml(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ComicVine credit roles → ComicInfo elements. CV roles are comma-separated
// ("penciler, cover"), one credit may land in several elements.
const ROLE_MAP = [
  [/writer|script|plot|story/i, 'Writer'],
  [/pencil|artist|painter|illustrator/i, 'Penciller'],
  [/inker/i, 'Inker'],
  [/colorist|colourist|colors|colours/i, 'Colorist'],
  [/letterer/i, 'Letterer'],
  [/cover/i, 'CoverArtist'],
  [/editor/i, 'Editor'],
];

/** Names out of a credits/characters array, whichever shape it arrived in.
 *  ComicVine sends `[{name}]`; Metron sends `[{name}]` for characters and
 *  `[{creator, role:[{name}]}]` for credits. Stored as JSON text, so a string
 *  needs parsing first. */
export function namesOf(v) {
  let a = v;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { return []; } }
  if (!Array.isArray(a)) return [];
  return [...new Set(a.map((x) => (typeof x === 'string' ? x : x?.name || x?.creator)).filter(Boolean))];
}

export function mapCredits(credits) {
  const out = {};
  for (const c of credits || []) {
    if (!c || !c.name) continue;
    for (const role of String(c.role || '').split(',')) {
      for (const [re, el] of ROLE_MAP) {
        if (re.test(role)) {
          (out[el] ||= new Set()).add(c.name);
          break;
        }
      }
    }
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v].join(', ')]));
}

// Build ComicInfo.xml from a cv_series row + cv_issues row. `type` is the
// catalog series' type: for 'manga' the file IS a volume, so Volume carries
// the number (the comic convention of Volume = start year reads as "volume
// 2023" in Kavita and Komga), Number is left out, and Manga says right-to-left.
export function buildComicInfoXml({ series, issue, type = 'comic' }) {
  const tags = [];
  const add = (el, v) => { if (v != null && String(v).trim() !== '') tags.push(`  <${el}>${esc(String(v).trim())}</${el}>`); };
  const manga = type === 'manga';

  add('Title', issue.name);
  add('Series', series.name);
  if (!manga) add('Number', issue.issue_number);
  add('Count', series.count_of_issues);
  add('Volume', manga ? issue.issue_number : series.start_year);
  if (manga) add('Manga', 'YesAndRightToLeft');
  add('Summary', stripHtml(issue.description));
  const date = issue.cover_date || issue.store_date;
  const m = date ? String(date).match(/^(\d{4})-(\d{2})-(\d{2})/) : null;
  if (m) { add('Year', Number(m[1])); add('Month', Number(m[2])); add('Day', Number(m[3])); }
  else if (series.start_year) add('Year', series.start_year);

  let credits = issue.credits;
  if (typeof credits === 'string') { try { credits = JSON.parse(credits); } catch { credits = []; } }
  for (const [el, names] of Object.entries(mapCredits(credits))) add(el, names);

  // Characters, teams, locations and story arcs are standard ComicInfo and
  // every other reader reads them — they were simply never written. ComicVine
  // first where it has them; Metron fills the rest, which for anything before
  // about 1980 is nearly all of it.
  add('Characters', namesOf(issue.character_credits).join(', ')
    || namesOf(issue.metron_characters).join(', '));
  add('Teams', namesOf(issue.team_credits).join(', ')
    || namesOf(issue.metron_teams).join(', '));
  add('Locations', namesOf(issue.location_credits).join(', '));
  add('StoryArc', namesOf(issue.story_arc_credits).join(', ')
    || namesOf(issue.metron_arcs).join(', '));
  add('PageCount', issue.metron_page_count);

  add('Publisher', series.publisher);
  add('Web', issue.site_detail_url || series.site_detail_url);
  // The ComicVine id in Notes is what other taggers key on, so it is written
  // only for a record from ComicVine. A row cached before catalogs were
  // recorded falls back to ComicVine's own id block.
  const noteId = issue.comicvine_id ?? issue.id;
  const source = issue.meta_source || series.meta_source || null;
  const [, cvLo, cvHi] = BUILTIN_CATALOG_RANGES.find(([n]) => n === 'comicvine');
  const fromCv = source ? source === 'comicvine' : (!isMintedId(noteId) && Number(noteId) >= cvLo && Number(noteId) < cvHi);
  const cvRef = issue.meta_ref || noteId;
  add('Notes', fromCv ? `Tagged by BackIssue from ComicVine issue ${cvRef}.` : 'Tagged by BackIssue.');

  return `<?xml version="1.0" encoding="utf-8"?>\n<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n${tags.join('\n')}\n</ComicInfo>`;
}

// Fetch + cache an issue's full detail (dates, summary, credits) once, ever —
// plus one extra fetch for rows cached before enrichment was enabled, so
// their Metron extras (price, barcode, stories, reprints) fill in lazily.
export async function ensureCvIssueDetail(db, client, cvIssueId) {
  const cached = getCvIssue(db, cvIssueId);
  const wantsEnrich = !!config.cvEnrich && cached && cached.has_detail && !cached.metron_checked;
  if (cached && cached.has_detail && !wantsEnrich) return cached;
  const d = await client.issue(cvIssueId);
  setCvIssueDetail(db, cvIssueId, {
    cover_date: d.cover_date, store_date: d.store_date,
    description: d.description, credits: d.credits, site_detail_url: d.site_detail_url,
    image_url: d.image_url,
    character_credits: d.character_credits, team_credits: d.team_credits,
    location_credits: d.location_credits, story_arc_credits: d.story_arc_credits,
    associated_images: d.associated_images,
    // Record the ASK, not just an answer. A metadata server that doesn't do
    // enrichment (the official ComicVine API ignores the parameter) returns no
    // `metron` key at all — and without a stamp, `wantsEnrich` stayed true and
    // re-fetched this issue's detail on every single access, forever, against
    // the user's own rate limit. Treat "asked and got nothing" as the miss it
    // is, so the speculative re-fetch happens exactly once.
    ...(config.cvEnrich || d.metron !== undefined ? { metron: d.metron ?? null } : {}),
  });
  return getCvIssue(db, cvIssueId);
}

// Download ComicVine detail (description, credits, dates, cover) for every
// cached issue that doesn't have it yet — the "Download issue metadata" tool.
// Sequential, so the CV client's own pacing/key rotation governs the rate;
// stops cleanly on a rate limit so a re-run finishes the rest. cv_issues only
// holds issues for series in the collection, so this is naturally scoped, and
// has_detail flips to 1 on each fetch so the set converges (no re-fetching).
export async function fetchAllIssueMetadata(db, client, onProgress = () => {}) {
  const ids = db.prepare('SELECT comicvine_id FROM cv_issues WHERE has_detail = 0 ORDER BY comicvine_id')
    .all().map((r) => r.comicvine_id);
  let fetched = 0;
  let failed = 0;
  let rateLimited = false;
  onProgress({ done: 0, total: ids.length });
  for (const id of ids) {
    try {
      await ensureCvIssueDetail(db, client, id);
      fetched++;
    } catch (e) {
      if (e?.rateLimited) { rateLimited = true; break; } // all keys throttled — stop, resume on re-run
      failed++;
    }
    onProgress({ done: fetched + failed, total: ids.length, message: `${fetched} fetched` });
  }
  const remaining = ids.length - fetched - failed;
  return rateLimited ? { fetched, failed, remaining } : { fetched, failed };
}

// Replace/insert ComicInfo.xml inside a CBZ buffer (used at download time).
export async function tagCbzBuffer(buffer, xml) {
  const zip = await JSZip.loadAsync(buffer);
  for (const name of Object.keys(zip.files)) {
    if (/(^|\/)comicinfo\.xml$/i.test(name)) zip.remove(name);
  }
  zip.file('ComicInfo.xml', xml);
  return keepPacked(zip).generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// Write ComicInfo.xml into a CBZ on disk. Normally only the zip's tail is
// rewritten (cbzTag.js), so a multi-GB file never enters memory. An archive
// that can't be tagged that way (zip64) is rebuilt in memory as before
// (atomic temp → rename), but only when it is small enough to do safely.
const REBUILD_MAX_BYTES = 512 * 1024 * 1024;
export async function writeComicInfo(cbzPath, xml) {
  if (!/\.cbz$/i.test(cbzPath)) throw new Error('can only tag .cbz files');
  // One writer per file: "Tag all" and a tag from the series page can meet.
  return withFileLock(cbzPath, () => writeLocked(cbzPath, xml));
}
async function writeLocked(cbzPath, xml) {
  try { return await writeComicInfoInPlace(cbzPath, xml); }
  catch (e) {
    if (e?.code !== 'NOT_SIMPLE_ZIP') throw e;
    const { size } = await fs.stat(cbzPath);
    if (size > REBUILD_MAX_BYTES) throw new Error(`${e.message}, and the file is too large to rebuild in memory (${Math.round(size / 1048576)}MB)`);
  }
  const buffer = await fs.readFile(cbzPath);
  const out = await tagCbzBuffer(buffer, xml);
  const { mode } = await fs.stat(cbzPath);
  const tmp = tempNameFor(cbzPath);
  try { await fs.writeFile(tmp, out, { flag: 'wx', mode }); await fs.rename(tmp, cbzPath); }
  catch (e) { if (e?.code !== 'EEXIST') await fs.rm(tmp, { force: true }).catch(() => {}); throw e; }
}

// Write the same XML as a sidecar next to the archive (atomic temp → rename).
// The archive is never opened, let alone rewritten — its bytes stay identical,
// which is the whole point (torrent/DC-share users keep seeding).
export async function writeSidecar(archivePath, xml) {
  const dest = sidecarPath(archivePath);
  const tmp = tempNameFor(dest); // short: the comic's own name may be as long as names can be
  try { await fs.writeFile(tmp, xml, 'utf8'); await fs.rename(tmp, dest); }
  catch (e) { await fs.rm(tmp, { force: true }).catch(() => {}); throw e; }
  return dest;
}

// Where a file's tags go: its library's override, else the global setting.
// 'embed' (write into the archive — the long-standing default) | 'sidecar'.
export function tagPlacementFor(db, seriesId) {
  const libId = seriesId ? db.prepare('SELECT library_id FROM series WHERE id=?').get(seriesId)?.library_id : null;
  const lib = libId ? db.prepare('SELECT tag_placement FROM libraries WHERE id=?').get(libId) : null;
  return lib?.tag_placement || config.tagPlacement || 'embed';
}

// The XML for an issue about to be downloaded: map its number to the
// series' CV issue, ensure detail, build. Returns null when unmatched (the
// download proceeds untagged).
export async function xmlForIssue(db, client, series, issueNumber) {
  if (!series || !series.cv_id) return null;
  const want = normalizeNumber(issueNumber);
  if (!want) return null;
  const cvIssue = db.prepare('SELECT * FROM cv_issues WHERE cv_series_id=?').all(series.cv_id)
    .find((i) => normalizeNumber(i.issue_number) === want);
  if (!cvIssue) return null;
  let issue = cvIssue;
  try { issue = await ensureCvIssueDetail(db, client, cvIssue.comicvine_id); }
  catch { /* tag with the cached stub (series/number/name) rather than fail */ }
  const cvSeries = getCvSeries(db, series.cv_id);
  if (!cvSeries) return null;
  return buildComicInfoXml({ series: cvSeries, issue, type: series.type || 'comic' });
}

// Tag one existing library file from its CV linkage. Records a tag_log entry.
export async function tagFileFromCv(db, client, filePath) {
  let row = getLibraryFile(db, filePath);
  // Surface tag problems on the Logs page (category 'tag'); successes are
  // summarized by the caller, so we don't log every tagged file.
  const log = (outcome, reason) => {
    logWarn(`Tag ${outcome}: ${row?.name || path.basename(filePath)} — ${reason}`, 'tag');
    return { outcome, reason };
  };
  if (!row) return log('error', 'file not in library index');
  if (!row.valid) return log('skipped', 'corrupt archive');
  // Sidecar placement never touches the archive — no CBR→CBZ conversion (a
  // .cbr keeps its bytes AND gets metadata, which embedding can't offer).
  const sidecar = tagPlacementFor(db, row.series_id) === 'sidecar';
  // Tagging writes ComicInfo.xml into a zip, so a .cbr must be converted to .cbz
  // first. Do it here (extracts all entries solid-safe, removes the .cbr), then
  // re-point the index row and tag the new .cbz.
  if (sidecar) {
    if (!/\.(cbz|cbr)$/i.test(filePath)) return log('skipped', 'not a comic archive');
  } else if (/\.cbr$/i.test(filePath)) {
    try {
      const { cbzPath } = await convertCbrToCbz(filePath);
      moveLibraryFile(db, filePath, cbzPath);
      filePath = cbzPath;
      row = getLibraryFile(db, cbzPath);
    } catch (e) { return log('error', `CBR→CBZ conversion failed: ${e?.message || e}`); }
  } else if (!/\.cbz$/i.test(filePath)) {
    return log('skipped', 'not a .cbz or .cbr (convert first)');
  }
  if (!row.cv_issue_id) return log('no-match', 'file not linked to a ComicVine issue');
  const cvIssue = getCvIssue(db, row.cv_issue_id);
  const cvSeries = cvIssue ? getCvSeries(db, cvIssue.cv_series_id) : null;
  if (!cvIssue || !cvSeries) return log('error', 'ComicVine cache missing for this issue');

  let issue = cvIssue;
  try { issue = await ensureCvIssueDetail(db, client, cvIssue.comicvine_id); }
  catch (e) {
    // A rate limit means all keys are spent — don't write a half-complete tag from
    // the stub (it would mark the file tagged and never get revisited). Propagate
    // so the batch halts and this file is retried on a later run.
    if (e?.rateLimited) throw e;
    /* any other detail error: proceed with the cached stub */
  }
  const owner = row.series_id ? db.prepare('SELECT type FROM series WHERE id=?').get(row.series_id) : null;
  const xml = buildComicInfoXml({ series: cvSeries, issue, type: owner?.type || 'comic' });
  try {
    if (sidecar) await writeSidecar(filePath, xml);
    else await writeComicInfo(filePath, xml);
  } catch (e) {
    return log('error', String(e?.message || e));
  }
  // Keep the index consistent with the rewritten file (new size/mtime, tagged).
  // A sidecar write leaves the archive untouched, so size/mtime don't move.
  const st = sidecar ? null : await fs.stat(filePath).catch(() => null);
  db.prepare('UPDATE library_files SET has_metadata=1, ci_series=?, ci_number=?, ci_volume=?, ci_title=?, size=COALESCE(?, size), mtime=COALESCE(?, mtime) WHERE path=?')
    .run(cvSeries.name, issue.issue_number, cvSeries.start_year, issue.name, st ? st.size : null, st ? Math.floor(st.mtimeMs) : null, filePath);
  return { outcome: 'tagged' };
}
