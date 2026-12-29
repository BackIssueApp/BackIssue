// Lossless PDF / EPUB → CBZ for downloads (Settings → Library → "Convert PDF
// and EPUB downloads to CBZ"). Official digital volumes come as a PDF or a
// fixed-layout EPUB holding exactly one image per page; those images are
// copied out as they are (a JPEG stays the same bytes, a raw Flate image is
// wrapped as a PNG) and zipped in page order, so the result can carry
// ComicInfo.xml and be read like any other comic. Nothing is ever rendered:
// a file that is not one-image-per-page is reported, not approximated, and
// the caller keeps the original.
import path from 'node:path';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import { entryReader, readText, totalFor, MAX_TEXT_BYTES, MAX_PAGE_BYTES, matchesChecksum } from './zipread.js';
import { load } from 'cheerio';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRawStream, PDFNumber, decodePDFRawStream } from 'pdf-lib';

const MAX_BYTES = 512 * 1024 * 1024; // pdf-lib parses in memory
const pageName = (i, total, ext) => `${String(i).padStart(Math.max(3, String(total).length), '0')}.${ext}`;
const STORE = { type: 'nodebuffer', compression: 'STORE' };

// ---------------------------------------------------------------- PNG
// A minimal PNG writer for 8-bit RGB or grayscale pixels: what a Flate image
// in a PDF decodes to. No alpha, no palette — those pages are refused above.
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
export function encodePng({ width, height, channels, pixels }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = channels === 3 ? 2 : 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------- PDF
const nameOf = (v) => (v instanceof PDFName ? v.decodeText() : null);
function filtersOf(dict) {
  const f = dict.get(PDFName.of('Filter'));
  if (f instanceof PDFName) return [f.decodeText()];
  if (f instanceof PDFArray) return f.asArray().map(nameOf).filter(Boolean);
  return [];
}
// Channels of an image's colour space, or null when it is not plain RGB/gray
// (indexed, CMYK, separations…), which a PNG cannot carry as-is.
function channelsOf(doc, cs) {
  const n = nameOf(cs);
  if (n === 'DeviceRGB' || n === 'CalRGB') return 3;
  if (n === 'DeviceGray' || n === 'CalGray') return 1;
  if (cs instanceof PDFArray && cs.size() >= 2 && nameOf(cs.get(0)) === 'ICCBased') {
    const s = doc.context.lookup(cs.get(1));
    const N = s?.dict?.get(PDFName.of('N'));
    if (N instanceof PDFNumber) return N.asNumber() === 3 ? 3 : N.asNumber() === 1 ? 1 : null;
  }
  return null;
}
// The page file for one image XObject, or why it cannot be one.
function imageFile(doc, s) {
  const d = s.dict;
  const filters = filtersOf(d);
  if (filters.includes('JPXDecode')) return { reason: 'JPEG 2000 image' };
  if (filters.includes('CCITTFaxDecode') || filters.includes('JBIG2Decode')) return { reason: 'fax-encoded image' };
  if (filters.includes('DCTDecode')) {
    if (filters.length !== 1) return { reason: 'JPEG wrapped in another encoding' };
    return { ext: 'jpg', buffer: Buffer.from(s.contents) }; // the JPEG, byte for byte
  }
  if (d.has(PDFName.of('SMask')) || d.has(PDFName.of('Mask')) || d.has(PDFName.of('Decode'))) return { reason: 'image with a mask or decode array' };
  const bpc = d.get(PDFName.of('BitsPerComponent'));
  if (!(bpc instanceof PDFNumber) || bpc.asNumber() !== 8) return { reason: 'image is not 8 bits per channel' };
  const channels = channelsOf(doc, d.get(PDFName.of('ColorSpace')));
  if (!channels) return { reason: 'image colour space is not RGB or grayscale' };
  const width = d.get(PDFName.of('Width'))?.asNumber?.(), height = d.get(PDFName.of('Height'))?.asNumber?.();
  if (!width || !height) return { reason: 'image has no size' };
  const size = width * height * channels;
  if (size > MAX_PAGE_BYTES || !unpacksWithin(s, size + height)) return { reason: 'image data does not match its size' }; // + a predictor byte per row
  let pixels;
  try { pixels = decodePDFRawStream(s).decode(); } catch (e) { return { reason: `image could not be decoded (${e?.message || e})` }; }
  if (pixels.length !== size) return { reason: 'image data does not match its size' };
  return { ext: 'png', buffer: encodePng({ width, height, channels, pixels }) };
}
// Is this stream no larger than `max` once unpacked? pdf-lib has no limit of
// its own, so anything but plain Flate counts as unknown.
function unpacksWithin(s, max) {
  const filters = filtersOf(s.dict);
  if (!filters.length) return s.contents.length <= max;
  if (filters.length !== 1 || filters[0] !== 'FlateDecode') return false;
  try { zlib.inflateSync(s.contents, { maxOutputLength: max }); return true; }
  catch (e) { return e?.code !== 'ERR_BUFFER_TOO_LARGE'; } // damaged: the decoder decides
}
// The operators of a content stream, in order. Strings, names, numbers and
// comments are passed over by PDF's own rules, so "f%x" is an f and "(f)" is
// not. Null when it does not parse.
const TOKEN = /%[^\r\n]*|<<|>>|<[0-9A-Fa-f\s]*>|\/[^\s()<>[\]{}/%]*|[[\]{}]|[^\s()<>[\]{}/%]+|\(/y;
function operators(src) {
  const ops = [];
  for (let i = 0; i < src.length;) {
    if (/\s|\0/.test(src[i])) { i++; continue; }
    TOKEN.lastIndex = i;
    const t = TOKEN.exec(src)?.[0];
    if (!t) return null;
    i += t.length;
    if (t === '(') {
      let depth = 1;
      for (; i < src.length && depth; i++) {
        if (src[i] === '\\') i++;
        else if (src[i] === '(') depth++;
        else if (src[i] === ')') depth--;
      }
      if (depth) return null;
    } else if (/^[A-Za-z'"]/.test(t)) {
      ops.push(t);
      if (t === 'BI') return ops; // an inline image: its data is not tokens
    }
  }
  return ops;
}
// Notes, stamps and form fields are drawn over the page from outside its
// content. Only a plain link shows nothing worth keeping.
function hasAnnotations(doc, page) {
  try {
    const list = doc.context.lookup(page.node.get(PDFName.of('Annots')));
    if (!list) return false;
    return list.asArray().some((ref) => {
      const a = doc.context.lookup(ref);
      return !['Link', 'Popup'].includes(nameOf(a.get(PDFName.of('Subtype')))) || !!a.get(PDFName.of('AP'));
    });
  } catch { return true; } // cannot tell
}
// What the page's content stream shows besides its one image: 'text',
// 'drawing', or null for nothing.
const TEXT_OPS = new Set(['Tj', 'TJ', "'", '"']);
const PAINT_OPS = new Set(['S', 's', 'F', 'f', 'f*', 'B', 'B*', 'b', 'b*', 'sh', 'BI']);
function extraContent(doc, page, budget) {
  if (hasAnnotations(doc, page)) return 'annotation';
  const c = page.node.Contents();
  if (!c) return 'no visible image';
  let text = '', joined = '';
  for (const r of c instanceof PDFArray ? c.asArray() : [c]) {
    const s = r instanceof PDFRawStream ? r : doc.context.lookup(r);
    if (!(s instanceof PDFRawStream) || !unpacksWithin(s, Math.min(MAX_TEXT_BYTES, budget.left))) return 'text'; // cannot tell: assume content we would lose
    try {
      // One stream can be named hundreds of times, so all of them share a budget.
      const part = Buffer.from(decodePDFRawStream(s).decode()).toString('latin1');
      budget.left -= part.length + 1024;
      if (budget.left < 0) return 'text';
      text += `${part}\n`;
      joined += part;
    } catch { return 'text'; }
  }
  const ops = operators(text); // the streams of a page are one, whatever token they were cut at
  // Some readers put them together with nothing in between, which can make an
  // operator out of two halves.
  const also = operators(joined) || [];
  if (!ops || [...ops, ...also].some((o) => TEXT_OPS.has(o))) return 'text';
  if ([...ops, ...also].some((o) => PAINT_OPS.has(o))) return 'drawing';
  return ops.filter((o) => o === 'Do').length === 1 ? null : 'no visible image';
}

/** Copy a one-image-per-page PDF's images into a CBZ. Resolves to
 *  { buffer, pages } or { reason } when the PDF is not that kind of file. */
export async function pdfToCbz(bytes) {
  if (bytes.length > MAX_BYTES) return { reason: 'PDF too large to convert in memory' };
  let doc, pages;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    pages = doc.getPages();
  } catch (e) { return { reason: `unreadable PDF (${e?.message || e})` }; }
  if (!pages.length) return { reason: 'no pages' };
  const out = new JSZip();
  const budget = { left: 8 * MAX_TEXT_BYTES };
  let room = totalFor(bytes.length); // for the pages taken out: one image can be on every page
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const res = page.node.Resources();
    const xo = res?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    const images = [];
    if (xo) {
      for (const [, ref] of xo.entries()) {
        const s = doc.context.lookup(ref);
        if (!(s instanceof PDFRawStream)) continue;
        const sub = nameOf(s.dict.get(PDFName.of('Subtype')));
        if (sub === 'Image') images.push(s);
        else if (sub === 'Form') return { reason: `page ${i + 1} has drawn content, not one image` };
      }
    }
    if (images.length !== 1) return { reason: `page ${i + 1} has ${images.length} images, not one` };
    const extra = extraContent(doc, page, budget);
    if (extra) return { reason: extra === 'text' ? `page ${i + 1} has text over the image` : extra === 'annotation' ? `page ${i + 1} has annotations over the image` : extra === 'drawing' ? `page ${i + 1} has drawn content, not one image` : `page ${i + 1} does not show its image once` };
    const img = imageFile(doc, images[0]);
    if (!img.buffer) return { reason: `page ${i + 1}: ${img.reason}` };
    if ((room -= img.buffer.length) < 0) return { reason: 'its pages unpack to more than a comic of this size holds' };
    out.file(pageName(i + 1, pages.length, img.ext), img.buffer);
  }
  return { buffer: await out.generateAsync(STORE), pages: pages.length };
}

// ---------------------------------------------------------------- EPUB
// Attribute by attribute, so data-src is not src and a value is never a name.
const attr = (tag, name) => {
  for (const [, k, a, b] of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) if (k.toLowerCase() === name) return a ?? b;
  return null;
};
// The pictures an XHTML page shows, by address ('' for one without).
function pageImages(html) {
  const out = [];
  const walk = (nodes) => {
    for (const n of nodes || []) {
      const tag = String(n.name || '').toLowerCase().replace(/^.*:/, '');
      const a = n.attribs || {};
      if (tag === 'img') out.push(a.src || '');
      else if (tag === 'image') out.push(a.href || a['xlink:href'] || Object.entries(a).find(([k]) => /:href$/.test(k))?.[1] || '');
      if (n.type !== 'comment') walk(n.children);
    }
  };
  walk(load(html, { xml: true }).root()[0].children);
  return out;
}
const join = (dir, rel) => path.posix.normalize(path.posix.join(dir, rel)).replace(/^\.\//, '');
// "%" is also a plain character in a file name.
const unescape = (s) => { try { return decodeURI(s); } catch { return s; } };
// Words on an XHTML page, outside its head, scripts and comments.
const hasWords = (html) => /[\p{L}\p{N}]/u.test(html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(head|script|style|title|desc|metadata)\b[\s\S]*?<\/\1\s*>/gi, '')
  .replace(/<\?[\s\S]*?\?>|<!\[CDATA\[|\]\]>|<!DOCTYPE[^>]*>/gi, '').replace(/<(?:"[^"]*"|'[^']*'|[^<>"'])*>/g, '').replace(/&(?:nbsp|#160|#xa0);/gi, ''));
// Other things a page can show: SVG shapes, embedded objects, pictures set in styles.
const DRAWN = /<(?:[\w-]+:)?(?:path|polygon|polyline|line|circle|ellipse|rect|use|object|embed|iframe|canvas|video|picture)\b|background(?:-image)?\s*:[^;"'}]*url\(/i;
// The same from a style sheet, which can also put a picture there as content.
const STYLED = /(?:background(?:-image)?|border-image(?:-source)?|list-style(?:-image)?|content)\s*:[^;}]*url\(|content\s*:\s*(?:&quot;|["'])[^"']*[\p{L}\p{N}]/iu;
const IMG = /\.(jpe?g|png|gif|webp)$/i;

/** Is this zip an EPUB? (A fixed-layout EPUB sniffs as a plain zip.) */
export async function isEpub(bytes) {
  // Names are stored plain, so most files are ruled out without opening them.
  if (!bytes.includes('META-INF/container.xml') && !bytes.includes('application/epub+zip')) return false;
  const zip = await JSZip.loadAsync(bytes).catch(() => null);
  if (!zip) return false;
  if (zip.file('META-INF/container.xml')) return true;
  const mt = zip.file('mimetype');
  return !!mt && /^application\/epub\+zip/.test(await readText(mt, 1024).catch(() => ''));
}

/** Copy a fixed-layout EPUB's page images, in spine order, into a CBZ.
 *  Resolves to { buffer, pages } or { reason }. */
export async function epubToCbz(bytes) {
  try { return await epubPages(bytes); }
  catch (e) { return { reason: String(e?.message || e) }; } // damaged, or too large to unpack
}
async function epubPages(bytes) {
  const zip = await JSZip.loadAsync(bytes).catch(() => null);
  if (!zip) return { reason: 'not a zip' };
  const read = entryReader({ total: totalFor(bytes.length) });
  const text = async (f) => (await read(f, MAX_TEXT_BYTES)).toString('utf8');
  const container = zip.file('META-INF/container.xml');
  if (!container) return { reason: 'no META-INF/container.xml' };
  const rootfile = (await text(container)).match(/<rootfile\b[^>]*>/i);
  const opfPath = rootfile ? attr(rootfile[0], 'full-path') : null;
  const opfFile = opfPath && zip.file(opfPath);
  if (!opfFile) return { reason: 'package document missing' };
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const opf = await text(opfFile);
  const manifest = new Map();
  for (const m of opf.matchAll(/<item\b[^>]*>/gi)) {
    const id = attr(m[0], 'id'), href = attr(m[0], 'href');
    if (id && href) manifest.set(id, { path: join(opfDir, unescape(href)), type: attr(m[0], 'media-type') || '', props: attr(m[0], 'properties') || '' });
  }
  const spine = [...opf.matchAll(/<itemref\b[^>]*>/gi)].map((m) => attr(m[0], 'idref')).filter(Boolean);
  if (!spine.length) return { reason: 'empty spine' };
  const pages = [];
  for (const id of spine) {
    const item = manifest.get(id);
    if (!item) return { reason: `spine item "${id}" is not in the manifest` };
    if (/^image\//.test(item.type)) { pages.push(item.path); continue; }
    if (/\bnav\b/.test(item.props)) continue; // the table of contents is not a page
    const f = zip.file(item.path);
    if (!f) return { reason: `${item.path} is missing from the archive` };
    const html = await text(f);
    // Every picture, however it is written; one without an address counts too.
    const body = html.replace(/<!--[\s\S]*?-->/g, '');
    const imgs = pageImages(html).map(unescape);
    if (DRAWN.test(body) || STYLED.test((body.match(/<style\b[\s\S]*?<\/style\s*>|\bstyle\s*=\s*(?:"[^"]*"|'[^']*')/gi) || []).join('\n'))) return { reason: `${item.path} has drawn content beside the image` };
    if (imgs.length !== 1) return { reason: `${item.path} has ${imgs.length} images, not one` };
    if (hasWords(html)) return { reason: `${item.path} has text beside the image` };
    pages.push(join(path.posix.dirname(item.path), imgs[0]));
  }
  if (!pages.length) return { reason: 'no page images' };
  const sheets = new Set([...manifest.values()].filter((i) => /^text\/css/i.test(i.type)).map((i) => i.path));
  for (const f of Object.values(zip.files)) {
    if (f.dir || !(sheets.has(f.name) || /\.css$/i.test(f.name))) continue;
    if (STYLED.test((await text(f)).replace(/\/\*[\s\S]*?\*\//g, ''))) return { reason: `${f.name} adds content to the pages` };
  }
  const out = new JSZip();
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const ext = (p.match(IMG) || [])[1];
    if (!ext) return { reason: `${p} is not a page image` };
    const f = zip.file(p);
    if (!f) return { reason: `${p} is missing from the archive` };
    const page = await read(f);
    // The new archive gets checksums of its own, which would hide the damage.
    if (!matchesChecksum(f, page)) return { reason: `${p} is damaged` };
    out.file(pageName(i + 1, pages.length, ext.toLowerCase().replace('jpeg', 'jpg')), page);
  }
  return { buffer: await out.generateAsync(STORE), pages: pages.length };
}
