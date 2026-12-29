import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import yauzl from 'yauzl';
import { load } from 'cheerio';
import JSZip from 'jszip';
import { onRarWorker } from './rarWorker.js';
import { toArrayBuffer, rarInfo, rarList, rarSums, rarExtract, rarVerify, rarToCbz } from './rarOps.js';
import { nameTaken, claimNames, moveToFreeName } from './claims.js';
import { recoverInterruptedTag, writeFinished, crc32 } from './cbzTag.js';
import { readText, readEntry, entryReader, matchesChecksum, keepPacked, totalFor, MAX_TEXT_BYTES } from './zipread.js';

// Must stay in step with the reader plugin's own page test (its pages.js) — it
// is the thing that decides whether a page is readable, and core calling a page
// "not an image" that the reader happily renders would condemn a good comic.
// The junk exclusion matters for counting: an archive whose only "images" are
// macOS resource forks has no pages in it.
const IMG_RE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
const JUNK_RE = /(^|\/)(__MACOSX\/|\._|\.DS_Store$)/i;
export function isImageName(name) { const n = String(name); return IMG_RE.test(n) && !JUNK_RE.test(n); }


// node-unrar-js has no streaming API — it loads the ENTIRE .cbr into memory (RAR
// has no seekable directory). Two safeguards keep this from OOM-crashing the
// process (which is uncatchable):
//  1. A concurrency gate — at most a few whole-archive RAR loads at once,
//     regardless of the caller's concurrency, so a folder of large .cbr files
//     can't multiply into gigabytes.
//  2. A hard ceiling — above this a single file could exceed the WASM heap on
//     its own, so we skip conversion and file it as-is (readable .cbr, untagged).
const MAX_RAR_CONCURRENT = 2;

// The conversion ceiling scales to what the host can spare rather than a fixed
// 400MB, so a big box converts large collected editions while a small container
// stays safe. Peak RSS during a repack is several× the archive size (it's copied
// into the unrar WASM heap, decompressed in memory, then rebuilt as a zip). We
// budget ~5% of memory — which keeps the historical ~400MB on a typical 8GB host
// — preferring a container's cgroup limit over the host's total RAM, and clamp
// to [400MB, 1GB]: never below the proven 400MB baseline, and well under the WASM
// 32-bit address-space limit (peak is ~2× the archive, so a ~1GB ceiling stays
// clear of 4GB). Set MAX_RAR_MB to override.
function computeMaxRarBytes() {
  const envMb = Number(process.env.MAX_RAR_MB);
  if (Number.isFinite(envMb) && envMb > 0) return Math.round(envMb * 1024 * 1024);
  const constrained = typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : 0;
  const budget = (Number.isFinite(constrained) && constrained > 0) ? constrained : os.totalmem();
  const FLOOR = 400 * 1024 * 1024, CEILING = 1024 * 1024 * 1024;
  return Math.max(FLOOR, Math.min(CEILING, Math.round(budget * 0.05)));
}
const MAX_RAR_BYTES = computeMaxRarBytes();
const MAX_RAR_MB = Math.round(MAX_RAR_BYTES / 1024 / 1024);
let rarActive = 0;
const rarQueue = [];
// Run fn while holding one of MAX_RAR_CONCURRENT slots; queues if none free.
function withRarSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      rarActive++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        rarActive--;
        const next = rarQueue.shift();
        if (next) next();
      });
    };
    if (rarActive < MAX_RAR_CONCURRENT) run(); else rarQueue.push(run);
  });
}
const isCI = (name) => /(^|\/)ComicInfo\.xml$/i.test(String(name));
const ARCHIVE_RE = /\.(cbr|cbz|rar|zip|7z)$/i;

/** A comic archive with no page in it is not a comic, however well-formed the
 *  container is. The case that brought this to light: releases packaged as a
 *  .cbz holding one .cbr plus ComicInfo.xml — a perfectly valid zip, readable
 *  metadata, and zero pages. They passed every check and sat in the library
 *  looking healthy, because nothing ever asked whether there was anything to
 *  read. Returns an error string, or null when the archive is fine.
 *
 *  Only comics are judged this way. An EPUB is a zip of XHTML that may hold no
 *  image at all and still be perfectly good; books come in through their own
 *  plugin and never reach here, but nothing should depend on that staying true. */
function noPagesError(names, path) {
  if (!/\.(cbz|cbr)$/i.test(String(path))) return null;
  if (names.some(isImageName)) return null;
  const nested = names.find((n) => ARCHIVE_RE.test(n));
  return nested
    ? `no pages — contains another archive (${String(nested).replace(/^.*[\/]/, '')}) instead of images`
    : 'no pages — the archive contains no images';
}

// Parse the fields we care about out of a ComicInfo.xml string.
export function parseComicInfo(xml) {
  try {
    const $ = load(xml, { xmlMode: true });
    const g = (t) => { const v = $(t).first().text().trim(); return v || null; };
    return { series: g('Series'), number: g('Number'), volume: g('Volume'), title: g('Title'), count: g('Count'), publisher: g('Publisher'), year: g('Year'),
      // Where taggers leave ComicVine breadcrumbs: Web is the CV detail URL,
      // Notes carries the id (ComicTagger's "[CVDB123]", Kapowarr/Mylar's
      // "Issue ID 123"). Used by the import scan's exact-match fast path.
      web: g('Web'), notes: g('Notes'),
      // ComicRack's Manga tag: "Yes" / "YesAndRightToLeft" — types the series.
      manga: g('Manga') };
  } catch { return null; }
}

// .cbz — read only the ZIP central directory (yauzl seeks to it), then extract
// just ComicInfo.xml if present. Reads ~KB, not the whole file.
function readZipInfo(path) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    yauzl.open(path, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return done({ ok: false, format: 'cbz', error: String(err?.message || 'open failed') });
      const names = [];
      let hasComicInfo = false;
      let comicInfo = null;
      zip.on('error', (e) => done({ ok: false, format: 'cbz', error: String(e?.message || e) }));
      zip.on('entry', (entry) => {
        names.push(entry.fileName);
        // Read ComicInfo.xml inline (openReadStream only works during iteration).
        if (isCI(entry.fileName)) {
          hasComicInfo = true;
          // Metadata this large is not metadata: leave it unread, keep the comic.
          if (entry.uncompressedSize > MAX_TEXT_BYTES) return zip.readEntry();
          zip.openReadStream(entry, (e, stream) => {
            if (e || !stream) return zip.readEntry();
            const chunks = [];
            let size = 0, over = false;
            const next = () => { if (!over) { over = true; zip.readEntry(); } };
            stream.on('data', (c) => {
              if (over) return;
              if ((size += c.length) > MAX_TEXT_BYTES) { chunks.length = 0; stream.destroy(); next(); return; }
              chunks.push(c);
            });
            stream.on('end', () => { if (!over) comicInfo = parseComicInfo(Buffer.concat(chunks).toString('utf8')); next(); });
            stream.on('error', next);
          });
        } else {
          zip.readEntry();
        }
      });
      zip.on('end', () => {
        const empty = noPagesError(names, path);
        done(empty
          ? { ok: false, format: 'cbz', error: empty, pageCount: 0, hasComicInfo, comicInfo }
          : { ok: true, format: 'cbz', pageCount: names.filter(isImageName).length, hasComicInfo, comicInfo });
      });
      zip.readEntry();
    });
  });
}

// .cbr — RAR has no end-of-file directory, so read the whole buffer (rare).
async function readRarInfo(path) {
  // Above the ceiling, don't risk loading it into memory at all.
  const size = await fs.stat(path).then((s) => s.size).catch(() => 0);
  if (size > MAX_RAR_BYTES) {
    return { ok: true, format: 'cbr', pageCount: null, hasComicInfo: false, comicInfo: null, oversized: true };
  }
  return withRarSlot(async () => {
    try {
      const { names, ciXmls } = await onRarWorker('info', { path }, async () => rarInfo(toArrayBuffer(await fs.readFile(path))));
      const pageCount = names.filter(isImageName).length;
      const claims = ciXmls.map((x) => (x && parseComicInfo(x)) || { unreadable: true });
      const hasCi = claims.length > 0;
      const comicInfo = claims[0]?.unreadable ? null : claims[0] || null;
      const empty = noPagesError(names, path);
      if (empty) return { ok: false, format: 'cbr', error: empty, pageCount: 0, hasComicInfo: hasCi, comicInfo };
      return { ok: true, format: 'cbr', pageCount, hasComicInfo: hasCi, comicInfo, claims };
    } catch (e) {
      return { ok: false, format: 'cbr', error: String(e?.message || e) };
    }
  });
}

// Detect the real archive format from its magic bytes — comic files are very
// often mislabeled (a RAR saved as .cbz, a ZIP saved as .cbr). Returns 'cbz' /
// 'cbr' / 'pdf', or null if the header is unreadable/unrecognized (caller then
// falls back to the extension). Real comic readers sniff too; trusting the
// extension is what made us flag readable files as "corrupt".
export async function sniffFormat(p) {
  let fh;
  try {
    fh = await fs.open(p, 'r');
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(8), 0, 8, 0);
    if (bytesRead >= 4) {
      if (buffer[0] === 0x50 && buffer[1] === 0x4b) return 'cbz';           // "PK"  → ZIP
      if (buffer.toString('latin1', 0, 4) === 'Rar!') return 'cbr';         // "Rar!" → RAR
      if (buffer.toString('latin1', 0, 4) === '%PDF') return 'pdf';         // "%PDF"
    }
  } catch { /* unreadable header → fall back to extension */ }
  finally { await fh?.close(); }
  return null;
}

/** A temp name beside `dest` for writing it before it is renamed into place.
 *  Every writer gets its own, so two jobs on one file can't mix their bytes.
 *  Short, so it fits wherever the real name does. Keeps the ".cbz.part" ending the library scan sweeps when it is stranded. */
export function tempNameFor(dest) {
  const { dir, ext } = nodePath.parse(String(dest));
  return nodePath.join(dir, `tmp-${process.pid.toString(36)}${(++tempSeq).toString(36)}-${Date.now().toString(36)}${ext}.part`);
}
let tempSeq = 0;

// A comic's sidecar metadata file: the same ComicInfo XML, next to the archive
// with the same basename (Batman 001.cbz → Batman 001.xml). Sidecars exist so
// tagging never rewrites the archive — the bytes stay identical for seeding
// (torrents) and share hashing (DC hubs).
export function sidecarPath(archivePath) {
  return String(archivePath).replace(/\.[^.\\/]+$/, '.xml');
}

async function readSidecarInfo(archivePath) {
  const sp = sidecarPath(archivePath);
  if (sp === String(archivePath) || !existsSync(sp)) return null;
  try {
    if ((await fs.stat(sp)).size > MAX_TEXT_BYTES) return null;
    const xml = await fs.readFile(sp, 'utf8');
    if (!/<ComicInfo[\s>]/i.test(xml)) return null; // some other .xml — not ours
    return parseComicInfo(xml);
  } catch { return null; }
}

// A PDF is not an archive: it's readable if its header is, and its page count
// is the number of page objects (a whole-file scan — fine at the sizes comics
// come in, skipped past 256 MB). Feeding PDFs to the ZIP reader flagged every
// one of them "corrupt: not a zip file".
// Count "/Type /Page" objects chunk by chunk, so a big PDF is never one huge
// string scanned in a single turn of the event loop. A match counts once its
// following character is known (the lookahead), and the carried tail lets a
// match that straddles two chunks be found whole.
const PDF_PAGE_RE = /\/Type\s*\/Page(?![s\w])/g;
async function countPdfPages(p) {
  const { createReadStream } = await import('node:fs');
  let tail = '', boundary = 0, n = 0, packed = false; // packed: objects can sit in compressed streams, uncounted
  const count = (text, upTo) => {
    for (const m of text.matchAll(PDF_PAGE_RE)) {
      const end = m.index + m[0].length;
      if (end > boundary && end <= upTo) n++;
    }
  };
  for await (const chunk of createReadStream(p, { highWaterMark: 4 * 1024 * 1024 })) {
    const text = tail + chunk.toString('latin1');
    packed ||= text.includes('/ObjStm');
    const upTo = text.length - 1;
    count(text, upTo);
    tail = text.slice(-256);
    boundary = upTo - (text.length - tail.length);
  }
  count(tail, tail.length);
  return { n, packed };
}

// A PDF ends with the position of its table of contents. A download cut short
// has lost it, and a reader shows nothing (or only the first pages). The tail
// is searched generously: some files carry junk after the end.
const PDF_TAIL = 1024 * 1024;
export function pdfEndProblem(tail, size) {
  const text = tail.toString('latin1');
  const end = [...text.matchAll(/startxref\s+(\d+)\s*%%EOF/g)].pop();
  // "startxref 0" is the first half of a web-optimized PDF, not its end; and
  // objects after the last end belong to a revision that was cut off.
  const whole = end && Number(end[1]) > 0 && Number(end[1]) < size
    && !/startxref|\d\s+\d+\s+obj\b/.test(text.slice(end.index + end[0].length));
  return whole ? null : 'incomplete PDF: the end of the file is missing';
}
/** The same for a PDF in memory. */
export const pdfBufferProblem = (buf) => pdfEndProblem(buf.subarray(Math.max(0, buf.length - PDF_TAIL)), buf.length);
async function pdfProblem(p) {
  const fh = await fs.open(p, 'r');
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, PDF_TAIL);
    const tail = Buffer.alloc(len);
    await fh.read(tail, 0, len, size - len);
    return pdfEndProblem(tail, size);
  } finally { await fh.close(); }
}

// The quick count reads the plain spelling of a page. Finding none proves
// nothing, so a parser has the word before a file is called empty. Null when it
// can't tell either.
async function parsedPdfPages(p, size) {
  if (size > 64 * 1024 * 1024) return null;
  try {
    const { PDFDocument } = await import('pdf-lib');
    return (await PDFDocument.load(await fs.readFile(p), { ignoreEncryption: true, updateMetadata: false })).getPageCount();
  } catch { return null; }
}

async function readPdfInfo(p) {
  try {
    const st = await fs.stat(p);
    let pageCount = null, unsure = false;
    const problem = await pdfProblem(p);
    if (problem) return { ok: false, format: 'pdf', error: problem };
    if (st.size <= 256 * 1024 * 1024) {
      const { n } = await countPdfPages(p);
      pageCount = n || await parsedPdfPages(p, st.size);
      if (pageCount === 0) return { ok: false, format: 'pdf', error: 'the PDF has no pages', pageCount: 0 };
    }
    // Good enough to read, but no proof that another copy can go.
    unsure = pageCount == null;
    return { ok: true, format: 'pdf', pageCount, unsure, hasComicInfo: false, comicInfo: null };
  } catch (e) {
    return { ok: false, format: 'pdf', error: String(e?.message || e) };
  }
}

export async function readArchiveInfo(path) {
  const p = String(path);
  const byExt = /\.cbr$/i.test(p) ? 'cbr' : /\.pdf$/i.test(p) ? 'pdf' : 'cbz';
  if (!existsSync(p)) return { ok: false, format: byExt, error: 'missing' };
  // Prefer the sniffed format so a mislabeled file (RAR bytes in a .cbz, etc.)
  // is read with the right decoder instead of being reported corrupt.
  const fmt = (await sniffFormat(p)) ?? byExt;
  const started = Date.now();
  let info = await (fmt === 'pdf' ? readPdfInfo(p) : fmt === 'cbr' ? readRarInfo(p) : readZipInfo(p));
  // Being tagged this moment? Then it says nothing about the file.
  if (!info.ok && fmt === 'cbz' && (await writeFinished(p) || (await fs.stat(p).catch(() => null))?.mtimeMs >= started - 2000)) info = await readZipInfo(p);
  // A tag the server was writing when it went down leaves a zip without an end.
  if (!info.ok && fmt === 'cbz' && !info.pageCount && await recoverInterruptedTag(p)) {
    console.warn(`${p}: an interrupted metadata write was undone`);
    info = await readZipInfo(p);
  }
  // A sidecar wins over embedded metadata: when both exist the sidecar is the
  // newer intent (written without touching the archive).
  const side = await readSidecarInfo(p);
  return side ? { ...info, hasComicInfo: true, comicInfo: side, sidecar: true } : info;
}

// Convert RAR bytes (a .cbr) into CBZ bytes in memory — THE one cbr→cbz core.
// Every conversion path (file convert, in-place repack, download import) must go
// through this: it extracts ALL entries in archive order (solid-archive safe;
// per-file subsets can spuriously fail on solid RARs), preserves ComicInfo.xml,
// uses STORE (pages are already-compressed JPEG/PNG — re-deflating burns CPU for
// ~zero gain), and runs inside the RAR concurrency gate with the size ceiling so
// concurrent conversions can't multiply into an uncatchable OOM.
export async function cbrBufferToCbz(buffer) {
  if (buffer.byteLength > MAX_RAR_BYTES) throw new Error(`too large to convert safely (${Math.round(buffer.byteLength / 1024 / 1024)}MB > ${MAX_RAR_MB}MB ceiling — raise it with MAX_RAR_MB)`);
  return withRarSlot(async () => {
    // The bytes are copied to the worker, not transferred: the caller keeps
    // its buffer (it may fall back to filing the original).
    const out = await onRarWorker('toCbz', { data: toArrayBuffer(buffer) }, () => rarToCbz(toArrayBuffer(buffer)));
    return Buffer.isBuffer(out) ? out : Buffer.from(out);
  });
}

// RAR entry access for plugins (the reader's CBR pages), on the RAR worker
// threads, inside the same slots and size ceiling as everything else here.
// Names are as stored in the archive (backslashes and all) and unsorted: the
// caller owns its page order. Throws for an archive over the ceiling.
function assertRarSize(size) {
  if (size > MAX_RAR_BYTES) throw new Error(`archive too large to open (${Math.round(size / 1024 / 1024)}MB > ${MAX_RAR_MB}MB ceiling — raise it with MAX_RAR_MB)`);
}

// The checksums of an archive's pages, or null when they can't be told: from its
// directory, or with `read` from what its pages really hold (a RAR's are checked
// while it is unpacked, see verifyArchive).
async function pageSums(path, { read = false } = {}) {
  let entries;
  if ((await sniffFormat(path)) === 'cbr') {
    if ((await fs.stat(path)).size > MAX_RAR_BYTES) return null;
    const sums = async () => rarSums(toArrayBuffer(await fs.readFile(path)));
    entries = await withRarSlot(() => onRarWorker('sums', { path }, sums));
  } else {
    entries = await new Promise((resolve, reject) => yauzl.open(path, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      const out = [];
      zip.on('error', reject);
      zip.on('entry', (e) => {
        if (!read || !isImageName(e.fileName)) { out.push({ name: e.fileName, crc: e.crc32, size: e.uncompressedSize }); return zip.readEntry(); }
        zip.openReadStream(e, (error, stream) => {
          const fail = (x) => { zip.close(); reject(x); };
          if (error) return fail(error);
          let crc = 0, size = 0;
          stream.on('data', (d) => { crc = crc32(d, crc); size += d.length; });
          stream.on('error', fail);
          stream.on('end', () => { out.push({ name: e.fileName, crc, size }); zip.readEntry(); });
        });
      });
      zip.on('end', () => resolve(out));
      zip.readEntry();
    }));
  }
  const pages = entries.filter((e) => isImageName(e.name));
  return pages.length && pages.every((e) => e.crc) ? pages.map((e) => `${e.crc >>> 0}:${e.size}`) : null;
}

/** Does archive `b` hold every page of archive `a`, byte for byte? */
export async function holdsPagesOf(b, a) {
  const [has, wants] = [await pageSums(b, { read: true }), await pageSums(a)];
  if (!has || !wants) return false;
  const left = new Map();
  for (const s of has) left.set(s, (left.get(s) || 0) + 1);
  return wants.every((s) => { const n = left.get(s) || 0; left.set(s, n - 1); return n > 0; });
}

/** Names of every file entry in a RAR archive (nothing is decompressed). */
export async function listRarEntries(path) {
  assertRarSize((await fs.stat(path)).size);
  return withRarSlot(async () => {
    return onRarWorker('list', { path }, async () => rarList(toArrayBuffer(await fs.readFile(path))));
  });
}

/** The named entries of a RAR archive (names as listRarEntries returns them),
 *  or every file entry when `names` is null, as Map(name → Buffer). Only what
 *  is asked for is decompressed (a solid archive still reads up to it). */
export async function extractRarEntries(path, names = null) {
  assertRarSize((await fs.stat(path)).size);
  const files = names ? [...names] : null;
  return withRarSlot(async () => {
    const entries = await onRarWorker('extract', { path, files }, async () => rarExtract(toArrayBuffer(await fs.readFile(path)), files));
    // Worker results arrive as ArrayBuffers, inline ones as Uint8Arrays: wrap either without copying.
    const toBuf = (b) => (b instanceof ArrayBuffer ? Buffer.from(b) : Buffer.from(b.buffer, b.byteOffset, b.byteLength));
    return new Map(entries.map(([name, bytes]) => [name, toBuf(bytes)]));
  });
}

// Convert a .cbr FILE into a .cbz (preserving all entries incl. ComicInfo.xml),
// written atomically, then remove the .cbr. Never clobbers an existing .cbz.
export async function convertCbrToCbz(path) {
  const cbzPath = String(path).replace(/\.cbr$/i, '.cbz');
  if (cbzPath === String(path)) throw new Error('not a .cbr');
  if (nameTaken(cbzPath)) throw new Error('target .cbz already exists');
  const release = claimNames(cbzPath);
  try { return await convertClaimed(path, cbzPath); } finally { release(); }
}
async function convertClaimed(path, cbzPath) {
  // Many ".cbr" files are actually ZIPs (mislabeled). There's nothing to unpack —
  // just rename so the extension is honest. (Feeding a ZIP to the RAR extractor is
  // exactly what produced "File is not RAR archive".)
  if ((await sniffFormat(path)) === 'cbz') {
    await moveToFreeName(path, cbzPath);
    return { cbzPath, renamed: true };
  }
  await assertRarConvertible(path); // stat check — don't read an oversized file into memory
  const src = await readArchiveInfo(path);
  const out = await cbrBufferToCbz(await fs.readFile(path));
  const tmp = tempNameFor(cbzPath);
  try {
    await fs.writeFile(tmp, out);
    // Prove the copy before the original goes: every page the RAR held must
    // be readable in the CBZ (the unwrap path checks the same way).
    const check = await readArchiveInfo(tmp);
    if (!check.ok || (src.ok && src.pageCount != null && check.pageCount !== src.pageCount)) {
      throw Object.assign(new Error(`${check.pageCount ?? 0} of ${src.pageCount ?? '?'} pages converted`), { code: 'ESHORTCONVERT' });
    }
    await moveToFreeName(tmp, cbzPath);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  await fs.unlink(path);
  return { cbzPath };
}

/** Unpack every entry of a CBZ held in memory. Throws when one can't be: the
 *  directory of a damaged download can still be fine. Resolves to true when
 *  they all match their checksums. (A size that is off by a byte is common and
 *  harmless, so sizes are not compared.) */
export async function zipIsWhole(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  let whole = true;
  const read = entryReader({ total: totalFor(buffer.length) });
  for (const f of Object.values(zip.files)) {
    if (f.dir) continue;
    let bytes;
    try { bytes = await read(f, isCI(f.name) ? MAX_TEXT_BYTES : undefined); }
    catch (e) {
      if (e?.code === 'ENTRY_TOO_BIG' && isCI(f.name)) continue; // treated as unreadable metadata
      throw e?.code === 'ENTRY_TOO_BIG' ? e : new Error(`corrupt archive: ${f.name} can't be unpacked`);
    }
    if (!matchesChecksum(f, bytes)) whole = false;
  }
  return whole;
}

/** The ComicInfo.xml inside a CBZ held in memory, parsed, or null when there is
 *  none. { unreadable: true } when there is one that can't be read. More than
 *  one can be in there: the others are in `also`, for whoever has to know
 *  whether they agree. */
export async function comicInfoOf(buffer) {
  const zip = await JSZip.loadAsync(buffer).catch(() => null);
  if (!zip) return null;
  const read = entryReader({ perEntry: MAX_TEXT_BYTES, total: totalFor(buffer.length) });
  const all = await Promise.all(Object.values(zip.files).filter((f) => !f.dir && isCI(f.name))
    .map((f) => read(f).then((b) => parseComicInfo(b.toString('utf8')) || { unreadable: true }, () => ({ unreadable: true }))));
  return all.length ? { ...all[0], also: all.slice(1) } : null;
}

/** Unwrap a comic archive whose only real content is ANOTHER archive — the
 *  "cbz holding a cbr" packaging some releases ship — so the pages come out to
 *  the top level where a reader can find them. Rewrites the file in place, at
 *  the same path, atomically.
 *
 *  Deliberately conservative: it refuses unless there is exactly one nested
 *  archive and no pages beside it, and it never replaces the original until the
 *  unwrapped result has been read back and proven to contain images. A file it
 *  will not touch is left exactly as it was, still flagged, for a human.
 *
 *  The outer ComicInfo.xml is carried across when the inner archive has none —
 *  that metadata is usually the only thing the outer wrapper added. */
export async function unwrapNestedArchive(path) {
  const p = String(path);
  const info = await readArchiveInfo(p);
  if (info.pageCount) return { unwrapped: false, reason: 'already has pages' };

  const out = await unwrapNestedBuffer(await fs.readFile(p));
  if (!out.buffer) return { unwrapped: false, reason: out.reason };
  // Its metadata would be gone for good: this replaces the user's own file.
  if (out.unreadableInfo || out.dropsInfo) return { unwrapped: false, reason: 'its metadata cannot be read' };

  const tmp = tempNameFor(p);
  await fs.writeFile(tmp, out.buffer);
  const check = await readArchiveInfo(tmp);          // prove it before destroying anything
  if (!check.ok || !check.pageCount) {
    await fs.unlink(tmp).catch(() => {});
    return { unwrapped: false, reason: 'unwrapped result had no pages' };
  }
  await fs.rename(tmp, p);
  return { unwrapped: true, pages: check.pageCount, wasRar: out.wasRar };
}

/** The unwrap itself, on bytes, so a download can be straightened out before it
 *  is ever written and the Tools pass can repair what is already on disk — one
 *  implementation, two callers. Returns { buffer, wasRar } or { reason }. */
export async function unwrapNestedBuffer(bytes) {
  const zip = await JSZip.loadAsync(bytes).catch(() => null);
  if (!zip) return { reason: 'not a zip' };
  const entries = Object.values(zip.files).filter((f) => !f.dir);
  if (entries.some((f) => isImageName(f.name))) return { reason: 'already has pages' };
  const nested = entries.filter((f) => ARCHIVE_RE.test(f.name));
  if (nested.length !== 1) return { reason: nested.length ? 'more than one archive inside' : 'nothing to unwrap' };

  const inner = await readEntry(nested[0], totalFor(bytes.length));
  // Trust the bytes, not the inner name: a ".cbr" inside is as likely to be a zip.
  const isRar = inner.length >= 4 && inner.toString('latin1', 0, 4) === 'Rar!';
  let out = isRar ? await cbrBufferToCbz(inner) : inner;

  // Carry the wrapper's metadata in if the inner archive brought none.
  const outZip = await JSZip.loadAsync(out).catch(() => null);
  if (!outZip) return { reason: 'inner archive unreadable' };
  const innerNames = Object.values(outZip.files).filter((f) => !f.dir).map((f) => f.name);
  if (!innerNames.some(isImageName)) return { reason: 'inner archive has no pages either' };
  const wrapper = entries.filter((f) => isCI(f.name));
  if (!wrapper.length) return { buffer: out, wasRar: isRar };
  // Every tag of the wrapper counts as a claim, also those that can't stay.
  const read = entryReader({ perEntry: MAX_TEXT_BYTES, total: totalFor(bytes.length) });
  const xmls = [];
  for (const f of wrapper) xmls.push(await read(f).catch(() => null));
  const wrapperInfo = await comicInfoOf(bytes);
  const innerCI = innerNames.find(isCI);
  if (!innerCI && !xmls[0]) return { buffer: out, wasRar: isRar, unreadableInfo: true, wrapperInfo };
  const kept = innerCI ? await readEntry(outZip.file(innerCI), MAX_TEXT_BYTES).catch(() => null) : xmls[0];
  if (!innerCI) {
    outZip.file('ComicInfo.xml', kept);
    out = await keepPacked(outZip).generateAsync({ type: 'nodebuffer', compression: 'STORE' });
  }
  return { buffer: out, wasRar: isRar, wrapperInfo, dropsInfo: xmls.some((x) => !x || !kept?.equals(x)) };
}

// Repack a mislabeled archive — RAR bytes carrying a .cbz/.zip name — into a
// genuine ZIP at the SAME path, so the extension finally tells the truth. Every
// entry (pages + ComicInfo.xml) is preserved; the rewrite is atomic (temp file +
// rename) so a crash mid-write can't leave a half-file. Returns { repacked, bytes }.
// Cheap stat-level guard so file-based converters never read an oversized RAR
// into memory just to have cbrBufferToCbz reject it.
async function assertRarConvertible(p) {
  const size = await fs.stat(p).then((s) => s.size).catch(() => 0);
  if (size > MAX_RAR_BYTES) throw new Error(`too large to convert safely (${Math.round(size / 1024 / 1024)}MB > ${MAX_RAR_MB}MB ceiling — raise it with MAX_RAR_MB)`);
}

export async function repackRarAsZip(path) {
  const p = String(path);
  await assertRarConvertible(p);
  const out = await cbrBufferToCbz(await fs.readFile(p)); // shared core: guarded, solid-safe
  const tmp = tempNameFor(p);
  await fs.writeFile(tmp, out);
  await fs.rename(tmp, p);
  return { repacked: true, bytes: out.length };
}

// Deep integrity: read/inflate every entry; ok:false if any fails.
export async function verifyArchive(path) {
  const info = await readArchiveInfo(path);
  if (!info.ok) return { ok: false, error: info.error };
  // A PDF has no archive to inflate: a readable header and page objects
  // (readArchiveInfo scanned them) is the whole check.
  if (info.format === 'pdf') return { ok: true, skipped: 'pdf' };
  // Use the format readArchiveInfo actually decoded (sniffed), not the extension
  // — a RAR-content .cbz must be verified as RAR, not handed to the zip reader.
  if (info.format === 'cbr') {
    // Too large to inflate in memory without risking an OOM — don't flag it
    // corrupt, just skip the deep check.
    const size = await fs.stat(path).then((s) => s.size).catch(() => 0);
    if (size > MAX_RAR_BYTES) return { ok: true, skipped: 'too large to verify' };
    return withRarSlot(async () => {
    try {
      // Extract ALL entries in archive order — solid-archive safe. A per-file
      // subset (extract({ files })) can spuriously fail on solid RARs and flag a
      // perfectly good file as corrupt. getFileList already proved the structure;
      // this confirms the entries actually inflate.
      const { extracted } = await onRarWorker('verify', { path }, async () => rarVerify(toArrayBuffer(await fs.readFile(path))));
      return extracted > 0 ? { ok: true } : { ok: false, error: 'no readable entries' };
    } catch (e) {
      // Over the unpacking limit says nothing about damage: not checked, as above.
      if (/too large to unpack/.test(String(e?.message))) return { ok: true, skipped: 'too large to verify' };
      return { ok: false, error: String(e?.message || e) };
    }
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    // autoClose:false — we close the fd ourselves, only once every entry has
    // fully drained. The default (autoClose) closes on the 'end' of entry
    // *enumeration*, which with concurrent read streams races the still-pending
    // reads and crashes fd-slicer with "Cannot read properties of null (fd)".
    // validateEntrySizes:false — some real-world CBZs declare an uncompressed size
    // that's off by a byte from what the deflate stream actually yields; every
    // comic reader opens them fine, so an off-by-one size is not corruption. We
    // still catch true corruption because a broken deflate stream errors in zlib.
    yauzl.open(path, { lazyEntries: true, autoClose: false, validateEntrySizes: false }, (err, zip) => {
      if (err || !zip) return resolve({ ok: false, error: String(err?.message || 'open') });
      let bad = false;
      const fin = (v) => {
        if (settled) return;
        settled = true;
        try { zip.close(); } catch { /* already closed */ }
        resolve(v);
      };
      zip.on('error', () => fin({ ok: false, error: 'zip error' }));
      zip.on('entry', (entry) => {
        if (/\/$/.test(entry.fileName)) return zip.readEntry();
        // Read this entry to completion BEFORE requesting the next one, so at most
        // one read stream is ever open — no fd is closed with reads outstanding.
        zip.openReadStream(entry, (e, s) => {
          if (e || !s) { bad = true; return zip.readEntry(); }
          s.on('data', () => {});
          s.on('error', () => { bad = true; zip.readEntry(); });
          s.on('end', () => zip.readEntry());
        });
      });
      zip.on('end', () => fin({ ok: !bad, error: bad ? 'entry crc/read failed' : undefined }));
      zip.readEntry();
    });
  });
}
