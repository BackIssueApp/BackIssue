// What the app does with a RAR archive, given its bytes. Runs on the RAR worker
// thread (rarWorker.thread.js), or on the main one when no thread can start.
import JSZip from 'jszip';
import { createExtractorFromData } from 'node-unrar-js';
import { MAX_TEXT_BYTES, assertUnpacks } from './zipread.js';

export const toArrayBuffer = (buf) =>
  (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength)
    ? buf.buffer
    : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
const isCI = (name) => /(^|[\\/])ComicInfo\.xml$/i.test(String(name));

async function open(data) {
  const ex = await createExtractorFromData({ data });
  return { ex, headers: [...ex.getFileList().fileHeaders].filter((h) => !h.flags?.directory) };
}
// [name, bytes] of the named entries, or of all in archive order (what a solid
// archive needs). Everything unpacked is held in memory, so it is limited first.
function* unpack({ ex, headers }, packed, files = null) {
  assertUnpacks(files ? headers.filter((h) => files.includes(h.name)) : headers, packed);
  for (const f of ex.extract(files ? { files } : {}).files) {
    if (f.extraction && !f.fileHeader.flags?.directory) yield [f.fileHeader.name, f.extraction];
  }
}

/** Entry names, and the text of every ComicInfo.xml: null for one that is too
 *  large or can't be unpacked (metadata unknown, not a corrupt archive). */
export async function rarInfo(data) {
  const rar = await open(data);
  const ci = rar.headers.filter((h) => isCI(h.name));
  const files = ci.filter((h) => h.unpSize <= MAX_TEXT_BYTES).map((h) => h.name);
  const text = new Map();
  if (files.length) {
    try { for (const [name, b] of unpack(rar, data.byteLength, files)) text.set(name, Buffer.from(b).toString('utf8')); }
    catch { /* metadata unknown */ }
  }
  return { names: rar.headers.map((h) => h.name), ciXmls: ci.map((h) => text.get(h.name) ?? null) };
}
/** Every file entry's name, as stored in the archive (nothing is unpacked). */
export const rarList = async (data) => (await open(data)).headers.map((h) => h.name);
/** Name, checksum and size of every file entry (nothing is unpacked). */
export const rarSums = async (data) => (await open(data)).headers.map((h) => ({ name: h.name, crc: h.crc, size: h.unpSize }));
/** [name, bytes] for the named entries, or every file entry when `files` is null. */
export const rarExtract = async (data, files) => [...unpack(await open(data), data.byteLength, files)];
/** How many entries unpack. */
export async function rarVerify(data) {
  let extracted = 0;
  for (const _ of unpack(await open(data), data.byteLength)) extracted++;
  return { extracted };
}
/** RAR bytes to CBZ bytes (stored, not packed: pages hardly shrink). */
export async function rarToCbz(data) {
  const zip = new JSZip();
  for (const [name, b] of unpack(await open(data), data.byteLength)) zip.file(name.replace(/\\/g, '/'), b);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
}
