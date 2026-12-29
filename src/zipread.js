// Reading entries of an untrusted zip that JSZip has opened. JSZip inflates an
// entry whole, whatever it grows to, so a few hundred kilobytes can become
// gigabytes and take the process down. Everything read from a downloaded or
// scanned archive goes through here, with a ceiling on the unpacked size.
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { crc32 } from './cbzTag.js';

const inflateRaw = promisify(zlib.inflateRaw);
const MB = 1024 * 1024;
export const MAX_TEXT_BYTES = 8 * MB;     // ComicInfo.xml, an EPUB page or package file
export const MAX_PAGE_BYTES = 256 * MB;   // one page image
export const MAX_TOTAL_BYTES = 2048 * MB; // everything one conversion takes out of an archive

const tooBig = (name, max) => Object.assign(new Error(`a file inside the archive is too large to unpack: ${name} (over ${Math.round(max / MB)}MB)`), { code: 'ENTRY_TOO_BIG' });

/** One entry's bytes, or an error when it is larger than `max` unpacked. */
export async function readEntry(file, max = MAX_PAGE_BYTES) {
  const d = file._data; // the entry as stored; absent on an entry added in memory
  if (Number(d?.uncompressedSize) > max) throw tooBig(file.name, max);
  const packed = d?.compressedContent;
  if (packed && d.compression?.magic === '\x08\x00') {
    // The stated size can lie, so the real one is enforced while inflating.
    try { return await inflateRaw(packed, { maxOutputLength: max }); }
    catch (e) { throw e?.code === 'ERR_BUFFER_TOO_LARGE' ? tooBig(file.name, max) : e; }
  }
  return file.async('nodebuffer');
}

/** Do an entry's unpacked bytes match the checksum stored with it? */
export const matchesChecksum = (file, bytes) => file._data?.crc32 == null || (crc32(bytes) >>> 0) === (file._data.crc32 >>> 0);

/** Make a zip that is written again carry its entries over as they are packed.
 *  JSZip would unpack each one (with no limit) only to pack it again. */
export function keepPacked(zip) {
  for (const f of Object.values(zip.files)) if (f._data?.compressedContent) f.options.compression = f._data.compression.magic === '\x08\x00' ? 'DEFLATE' : 'STORE';
  return zip;
}

/** How much one archive may unpack to: page images hardly shrink when zipped. */
export const totalFor = (packed) => Math.min(MAX_TOTAL_BYTES, Math.max(256 * MB, packed * 4));

/** Refuse an archive by the sizes it states (RAR, which is unpacked in one go). */
export function assertUnpacks(headers, packed) {
  const total = totalFor(packed);
  let left = total;
  for (const h of headers) {
    if (h.unpSize > MAX_PAGE_BYTES) throw tooBig(h.name, MAX_PAGE_BYTES);
    if ((left -= h.unpSize) < 0) throw tooBig(h.name, total);
  }
}

export const readText = async (file, max = MAX_TEXT_BYTES) => (await readEntry(file, max)).toString('utf8');

/** A reader for many entries of one archive that also limits their sum. */
export function entryReader({ perEntry = MAX_PAGE_BYTES, total = MAX_TOTAL_BYTES } = {}) {
  let sum = 0, last = Promise.resolve();
  const read = async (file, max) => {
    const left = total - sum;
    if (left <= 0) throw tooBig(file.name, total);
    const buf = await readEntry(file, Math.min(max, left));
    sum += buf.length;
    return buf;
  };
  // One at a time, so each read knows what the ones before it used.
  return (file, max = perEntry) => { const go = () => read(file, max); last = last.then(go, go); return last; };
}
