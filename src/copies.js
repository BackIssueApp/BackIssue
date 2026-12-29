// Which files of a series are copies of each other, asked before any of them is
// deleted. The link between a file and an issue can come from nothing but a
// number, so it is not proof. A file counts as a copy only when its whole name
// reads as "this series, this number", with nothing unexplained in between, and
// its tag agrees. Anything else is kept: a spare copy costs some space, a
// deleted book is gone.
import fs from 'node:fs/promises';
import { getCvIssue, getCvSeries, getIssueById, fileIssueOverridesForSeries, seriesCollectionDetail } from './db.js';
import { normalizeNumber } from './matcher.js';
import { seriesNaming } from './cvmatch.js';
import { withoutSeriesTitle, comicVineIds } from './scanner.js';
import { isMintedId } from './metron.js';
import { detectEdition } from './editions.js';

// The kinds of book a filename announces beyond a plain issue or volume. Words
// from the series' own name say nothing ("Batman Annual 001" in the series
// "Batman Annual" is a regular issue of it).
const KIND = 'holiday special|annual|special|tpb|trade paperback|trade|hc|hardcover|omnibus|ogn|graphic novel|compendium|collection|collected|deluxe|giant[ -]size|one[ -]?shot|chapter|ch(?=\\.?\\s*\\d)|c(?=\\.?\\s*\\d)';
const KIND_RE = new RegExp(`\\b(?:${KIND})(?![a-z])`, 'gi');
const words = (s) => String(s || '').toLowerCase().replace(/[_.]/g, ' ');
function kindsOf(name, names, about = '') {
  // `about` is what the tag and the catalog say: it can add a kind, never excuse a name.
  const kinds = (s) => new Set(withoutC2c(words(s)).match(KIND_RE) || []);
  const [own, said] = [kinds(names.join(' ')), kinds(name)];
  // And "Batman 001" in the series "Batman Annual" is not one of its issues.
  return [...[...said, ...kinds(about)].filter((k, i, all) => !own.has(k) && all.indexOf(k) === i), ...[...own].filter((k) => !said.has(k)).map((k) => `no ${k}`)].sort().join(',');
}

// The runs a name or tag states: "Vol. 2 #001" is not a copy of "Vol. 3 #001", nor
// "V2016 #001" of "V2020 #001". A name without one says nothing about it.
const RUNS = [[/\bv(?:ol(?:ume)?)?\s*0*(\d{1,3})(?=\s+#\s*\d)/g, /^\s*0*(\d{1,3})\s*$/], [/\bv(?:ol(?:ume)?)?\s*((?:19|20)\d{2})(?!\d)/g, /^\s*((?:19|20)\d{2})\s*$/]];
const otherRun = (a, b) => RUNS.some(([inName, inTag]) => new Set([a, b]
  .flatMap((f) => [...[...words(f.name).matchAll(inName)].map((m) => m[1]), String(f.ci_volume ?? '').match(inTag)?.[1]])
  .filter(Boolean)).size > 1);
const severalRuns = (files) => files.some((a) => files.some((b) => otherRun(a, b)));

const stemOf = (name) => String(name).replace(/\.(cbz|cbr|pdf|zip|rar)$/i, '');
const withoutC2c = (s) => s.replace(/\bc2c\b/gi, ''); // "cover to cover", a scan tag, not a chapter

// What may stand between the series' name and the number: separators, tags in
// brackets, a kind of book, a volume marker. Not a bare year: "Spider-Man 2099 001" is another
// series.
const SKIP = [
  /[\s_,:-]+/y,
  /\.(?!\d)/y,
  /^\.(?=\d{3})/y, // "Batman.001", but "Batman .5" is a half issue
  /\([^)]*\)|\[[^\]]*\]/y,
  new RegExp(`(?:${KIND})(?![a-z])`, 'iy'),
  /v(?:ol(?:ume)?)?\.?\s*(?:19|20)\d{2}(?!\d)/iy,
  /(?:issue|iss|no|nr)\.?(?=\s*#?\d)/iy,
];
const VOLUME = /v(?:ol(?:ume)?)?\.?\s*\d{1,3}(?=\s+#\d)/iy; // "Vol. 2 #003" in a comic
const NUMBER = /(?:#\s*)?(-?\d+(?:\.\d{1,2}(?!\d))?(?:\.?[a-z]{1,2})?|\d*[½¼¾])(?![\p{L}\p{N}])/iuy;
const AFTER = /^(?:[\s.,:-]|\b(?:19|20)\d{2}\b|\bof\s*\d+\b|\b(?:digital|webrip|hybrid|scan|old|copy|backup|fixed|repack)\b)*$/i;
const SEVERAL = /\bcollect|\bparts?\b|\bpt\b|\bbooks?\b|\bbind|\bedition\b|\b(?:issues|vols|volumes|chapters)\b|\d\s*-?\s*in\s*-?\s*\d/i;
// A subtitle can sit in brackets too ("Batman (The Long Halloween) 001"), so
// only these are passed over: years and dates, "of 6", scan words, a kind of
// book, a " (123)" on a second copy, and the well-known release groups.
const BRACKET = new RegExp(`^\\s*(?:(?:19|20)\\d{2}(?:-(?:19|20)?\\d{2}){0,2}|of\\s*\\d+|\\d{1,9}|\\d{3,4}p?x?|(?:(?:digital|webrip|web|hd|hybrid|scan|old|copy|backup|fixed|repack|f|en|eng|english)[\\s.-]*)*|${KIND})\\s*$`, 'i');
const GROUP = /^(?:[a-z0-9]+-)*(?:dcp|empire|minutemen|novus|oroboros|danke|1r0n|lucaz|megan|cps|archangel|nahga)$/i;
function knownBrackets(rest) {
  const tags = [...rest.matchAll(/\(([^)]*)\)|\[([^\]]*)\]/g)].map((m) => m[1] ?? m[2]);
  return tags.every((t) => BRACKET.test(t) || GROUP.test(t));
}
// A bare number, or "#1", in a manga folder may well be a chapter, so a volume
// must say so. "V2020 #003" is what this app called volume 3 before 0.9.5.
const MANGA_NUMBER = /(?:v(?:ol(?:ume)?)?\.?\s*|(?<=v\d{4}\s*)#\s*)(\d+(?:\.\d{1,2}(?!\d))?)(?![\p{L}\p{N}])/iuy;

/** The one issue number the filename states, or null when it is not plainly
 *  "series, number", or names more than one. */
export function statedNumber(name, { titles, manga = false }) {
  const stem = withoutC2c(stemOf(name).replace(/_/g, ' '));
  const rest = withoutSeriesTitle(stem, titles);
  if (rest == null) return null;
  const front = stem.match(/^\s*(?:(?:\[[^\]]*\]|\([^)]*\))\s*)+/);
  if (front && !knownBrackets(front[0])) return null; // "[FCBD] Batman 001"
  let at = 0;
  const skip = manga ? SKIP : [...SKIP, VOLUME];
  for (let moved = true; moved;) {
    moved = false;
    for (const re of skip) {
      re.lastIndex = at;
      const m = re.exec(rest);
      if (m) { at += m[0].length; moved = true; }
    }
  }
  const re = manga ? MANGA_NUMBER : NUMBER;
  re.lastIndex = at;
  const m = re.exec(rest);
  if (!m) return null;
  if (/\s-$/.test(rest.slice(0, at)) && !m[0].startsWith('#')) return null; // "Series -1": minus one, or a dash?
  // After the number only tags, a year, "of 6" and the usual scan words may
  // follow. A story title, a second number or a part means: not sure.
  const undated = (t) => t.replace(/\b(?:19|20)\d{2}-\d{2}(?:-\d{2})?\b/g, ' ');
  const after = undated(rest.slice(at + m[0].length)).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  if (!AFTER.test(after)) return null;
  // What the brackets say counts too: "(001-006)", "(Collects 1 through 6)",
  // "(3-in-1 Edition)", "(Part 1 of 2)".
  if (SEVERAL.test(rest) || !knownBrackets(rest)) return null;
  const range = [...undated(rest).matchAll(/(\d+)\s*(?:[-–—&+,]|and|to|thru|through)\s*#?(\d+)/gi)];
  if (range.some((r) => !/^(?:19|20)\d{2}$/.test(r[1]))) return null;
  return normalizeNumber(m[1]);
}

// Does everything the file says about itself fit issue `num`?
function saysItIs(f, num, naming) {
  return !!num && statedNumber(f.name, naming) === num && tagFits(f, num, naming);
}

// The embedded tag, when there is one, names this series and this number.
function tagFits(f, num, naming) {
  if (f.ci_series) {
    const extra = withoutSeriesTitle(f.ci_series, naming.titles);
    if (extra == null || /[\p{L}\p{N}]/u.test(extra.replace(/\((?:19|20)\d{2}\)/g, ' '))) return false; // tagged as another series
  }
  const tag = taggedNumber(f, naming);
  return tag == null || !num || tag === num;
}

// Manga tags carry the number as the volume (see fileIssueKeys).
function taggedNumber(f, naming) {
  const tag = f.ci_number || (naming.manga && /^\d{1,3}(\.\d+)?$/.test(f.ci_volume || '') ? f.ci_volume : null);
  if (tag == null) return null;
  const count = String(tag).match(/^\s*(\d+(?:\.\d+)?)\s*\(?\s*of\b/i); // "1 (of 6)"
  return normalizeNumber(count ? count[1] : tag);
}

function reader(db, seriesId) {
  const naming = seriesNaming(db, seriesId);
  const overrides = fileIssueOverridesForSeries(db, seriesId);
  const numbers = new Map();
  const numberOf = (id) => {
    if (id == null) return null;
    if (!numbers.has(id)) numbers.set(id, normalizeNumber(getCvIssue(db, id)?.issue_number) || null);
    return numbers.get(id);
  };
  return {
    naming, numberOf,
    // The tag's series and the issue it was fetched as count too: a naming
    // pattern without {edition} writes an annual like a regular issue.
    kind: (f) => kindsOf(f.name, naming.names, [f.ci_series, f.issue_id != null ? detectEdition(getIssueById(db, f.issue_id)?.title)?.type : ''].join(' ')),
    // Someone said outright that this file is this issue.
    byHand: (f) => f.cv_issue_id != null && overrides.get(f.path) === f.cv_issue_id,
    fits: (f, num) => saysItIs(f, num, naming),
    // Do the two tags name different numbers?
    tagsDiffer: (a, b) => { const [x, y] = [a, b].map((f) => taggedNumber(f, naming)); return x != null && y != null && x !== y; },
    tagFits: (f, num) => tagFits(f, num, naming),
  };
}

const COLS = 'path, dir, name, ci_series, ci_number, ci_volume, cv_issue_id, issue_id, valid, has_metadata, page_count, size, mtime, doubtful';

// Two files of one issue in one folder with the same name but for the format, or
// the " (123)" a new download carries while the old copy still has its name.
const twinKey = (f) => `${f.cv_issue_id}|${f.dir}|${stemOf(f.name).replace(/ \(\d+\)$/, '').toLowerCase()}`;

/** Does the metadata a download came with (`info`) name another series, run or
 *  number than the issue it was filed as? Metadata that can't be read might. */
export function saysAnotherBook(db, row, seriesId, info) {
  if (info.unreadable) return true;
  const want = row?.cv_issue_id;
  const { cvIssueId, cvVolumeId } = comicVineIds(info);
  if (cvIssueId && want != null && !isMintedId(want) && !isMintedId(cvIssueId) && cvIssueId !== want) return true;
  const r = reader(db, seriesId);
  const cv = want != null && getCvSeries(db, getCvIssue(db, want)?.cv_series_id);
  if (cvVolumeId && cv && !isMintedId(cv.comicvine_id) && !isMintedId(cvVolumeId) && cvVolumeId !== cv.comicvine_id) return true;
  const year = String(info.series || '').match(/\(((?:19|20)\d{2})\)/)?.[1];
  if (cv?.start_year && !r.naming.manga && [info.volume, year].some((v) => otherRun({ name: '', ci_volume: v }, { name: '', ci_volume: cv.start_year }))) return true;
  const num = r.numberOf(row?.cv_issue_id) || (row?.issue_id != null ? normalizeNumber(getIssueById(db, row.issue_id)?.issue_number) : null);
  return !r.tagFits({ ci_series: info.series, ci_number: info.number, ci_volume: info.volume }, num);
}

/** Older files that the freshly imported `row` replaces. `known`: the caller
 *  asked for exactly this issue, so the link is not a guess from its number. */
export function copiesReplacedBy(db, row, seriesId, { known = false } = {}) {
  const r = reader(db, seriesId);
  const asked = row.issue_id != null ? normalizeNumber(getIssueById(db, row.issue_id)?.issue_number) : null;
  const num = r.numberOf(row.cv_issue_id) || asked || statedNumber(row.name, r.naming);
  if (!r.tagFits(row, num) || (!known && asked && asked !== num)) return []; // not the book that was asked for, or a wrong tag
  const sure = known || r.byHand(row) || r.fits(row, num);
  if (!sure && row.issue_id == null) return [];
  const kind = r.kind(row);
  const copies = db.prepare(`SELECT ${COLS} FROM library_files WHERE series_id=? AND path<>? AND doubtful=0`).all(seriesId, row.path).filter((f) => {
    const sameCv = row.cv_issue_id != null && f.cv_issue_id === row.cv_issue_id;
    if (!sameCv && row.cv_issue_id != null && f.cv_issue_id != null) return false; // another issue's file
    const sameIssue = sameCv || (row.issue_id != null && f.issue_id === row.issue_id);
    if (!sameCv && row.issue_id != null && f.issue_id != null && f.issue_id !== row.issue_id) return false;
    if (r.kind(f) !== kind || otherRun(f, row) || r.tagsDiffer(f, row)) return false;
    if (sameCv && r.byHand(f)) return r.tagFits(f, num);
    return (sameIssue && twinKey(f) === twinKey(row) && r.tagFits(f, num)) || (sure && r.fits(f, num));
  });
  return severalRuns(copies) ? [] : copies; // which of them is it a copy of?
}

/** The series' files grouped into real copies of one issue, valid and broken
 *  ones together. Files whose identity is unclear are left out. */
function copyGroups(rows, r) {
  const groups = new Map();
  const count = new Map(); // most issues have one file; those need no look
  for (const f of rows) count.set(f.cv_issue_id, (count.get(f.cv_issue_id) || 0) + 1);
  for (const f of rows) {
    if (count.get(f.cv_issue_id) < 2) continue;
    const num = r.numberOf(f.cv_issue_id);
    if (r.byHand(f) ? !r.tagFits(f, num) : !r.fits(f, num)) continue;
    const k = `${f.cv_issue_id}|${r.kind(f)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  return [...groups.values()].filter((g) => g.length > 1 && !severalRuns(g));
}
const linkedFiles = (db, seriesId) => db.prepare(`SELECT ${COLS} FROM library_files WHERE series_id=? AND cv_issue_id IS NOT NULL AND doubtful=0`).all(seriesId);

/** Broken files that a valid copy already covers: [{ file, keepers }]. */
export function supersededFiles(db, seriesId) {
  const rows = linkedFiles(db, seriesId);
  if (!rows.some((f) => !f.valid)) return [];
  const out = new Map();
  const r = reader(db, seriesId);
  for (const g of copyGroups(rows, r)) {
    const keepers = g.filter((f) => f.valid);
    if (keepers.length) for (const file of g) if (!file.valid) out.set(file.path, { file, keepers });
  }
  const good = new Map(rows.filter((f) => f.valid).map((f) => [twinKey(f), f]));
  for (const file of rows) {
    const twin = !file.valid && !out.has(file.path) && good.get(twinKey(file));
    if (twin && r.kind(file) === r.kind(twin) && !otherRun(file, twin) && [file, twin].every((f) => r.tagFits(f, r.numberOf(f.cv_issue_id)))) out.set(file.path, { file, keepers: [twin] });
  }
  return [...out.values()];
}

/** Sets of two or more valid copies of one issue. */
export function duplicateSets(db, seriesId) {
  return copyGroups(linkedFiles(db, seriesId).filter((f) => f.valid), reader(db, seriesId));
}

/** The series page's data, with its counts of removable files taken from the
 *  same rules the cleanup follows. */
export async function seriesDetail(db, seriesId, userId = null) {
  const d = seriesCollectionDetail(db, seriesId, userId);
  if (!d?.superseded && !d?.duplicates) return d;
  // Only what is still on disk: a file deleted since the last scan is no copy.
  // A share that takes its time holds up this page only, and not for long.
  const old = d.superseded ? supersededFiles(db, seriesId) : [], sets = d.duplicates ? duplicateSets(db, seriesId) : [];
  const paths = [...new Set([...old.flatMap((o) => [o.file, ...o.keepers]), ...sets.flat()].map((f) => f.path))];
  const gone = new Set();
  let late = false, next = 0, timer;
  const look = async () => { while (!late && next < paths.length) { const p = paths[next++]; if (!await fs.stat(p).then((st) => st.isFile(), () => false)) gone.add(p); } };
  await Promise.race([Promise.all(Array.from({ length: 8 }, look)), new Promise((r) => { timer = setTimeout(r, 2000); })]);
  late = true; clearTimeout(timer);
  const there = (f) => !gone.has(f.path);
  if (d.superseded) d.superseded = old.filter(({ file, keepers }) => there(file) && keepers.some(there)).length;
  if (d.duplicates) d.duplicates = sets.reduce((n, set) => n + Math.max(0, set.filter(there).length - 1), 0);
  return d;
}
