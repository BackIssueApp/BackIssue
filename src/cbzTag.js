// Write ComicInfo.xml into a .cbz ON DISK, without loading the archive.
//
// A zip's table of contents (the central directory) sits at the very end of
// the file, after every entry's data. So tagging only has to touch the tail:
// the new ComicInfo.xml entry is added behind the old end record, followed by
// a fresh directory (the old records, minus any previous ComicInfo.xml, plus
// the new one) and a new end record. The page entries are never read or
// rewritten, so memory and I/O stay a few kilobytes whatever the file's size
// (rebuilding a multi-GB collected edition in memory ran the host out of it).
//
// Nothing that was in the file is overwritten: until the last byte is written
// the old directory is still there. A write that fails is cut off again, and
// one the power went out on is cut off by recoverInterruptedTag. The price is
// a few kilobytes of old directory left behind by each tagging. Zip64 archives
// (over 4GB or 65535 entries) and anything unexpected throw NOT_SIMPLE_ZIP so
// the caller can fall back.
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

// Files being tagged right now, each with the end of its queue.
const locks = new Map();
const lockKey = (p) => (process.platform === 'win32' ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));
export async function withFileLock(file, fn) {
  const k = lockKey(file);
  const mine = (locks.get(k) || Promise.resolve()).then(fn, fn);
  const settled = mine.then(() => {}, () => {});
  locks.set(k, settled);
  try { return await mine; } finally { if (locks.get(k) === settled) locks.delete(k); }
}

/** Waits for a tag being written into this file; true when there was one. Until
 *  its last step the archive can not be read. */
export async function writeFinished(file) {
  const busy = locks.get(lockKey(file));
  if (busy) await busy;
  return !!busy;
}

// fs may write or read less than asked for.
async function writeAll(fh, buf, at) {
  for (let n = 0; n < buf.length;) {
    const { bytesWritten } = await fh.write(buf, n, buf.length - n, at + n);
    if (!bytesWritten) throw new Error('the disk accepted no more data');
    n += bytesWritten;
  }
}
async function readAll(fh, buf, at) {
  for (let n = 0; n < buf.length;) {
    const { bytesRead } = await fh.read(buf, n, buf.length - n, at + n);
    if (!bytesRead) throw notSimple('unexpected end of file');
    n += bytesRead;
  }
}

const EOCD_SIG = 0x06054b50, CD_SIG = 0x02014b50, LOCAL_SIG = 0x04034b50;
const EOCD_LOCATOR64_SIG = 0x07064b50;
// How every entry we write begins: signature, version, no flags, deflate.
const HEAD = Buffer.from([0x50, 0x4b, 3, 4, 20, 0, 0, 0, 8, 0]);
const ENTRY_NAME = Buffer.from('ComicInfo.xml');
// An empty extra field behind the name: tells our entries from another program's.
const MARK = Buffer.from([0x42, 0x49, 0, 0]);
const DATA_AT = 30 + ENTRY_NAME.length + MARK.length;
const COMICINFO_RE = /(^|\/)comicinfo\.xml$/i;

let crcTable = null;
/** `before`: the checksum of what came before `buf`, to go through a file in parts. */
export function crc32(buf, before = 0) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf, before) >>> 0;
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = (before ^ 0xffffffff) >>> 0;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function notSimple(why) {
  const e = new Error(`can't tag in place: ${why}`);
  e.code = 'NOT_SIMPLE_ZIP';
  return e;
}

// MS-DOS time/date for the new entry's timestamp.
function dosDateTime(d = new Date()) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

// Locate and read the end record + central directory from the file's tail.
async function readDirectory(fh, size) {
  const tailLen = Math.min(size, 65535 + 22);
  const tail = Buffer.alloc(tailLen);
  await readAll(fh, tail, size - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG && i + 22 + tail.readUInt16LE(i + 20) === tailLen) { eocd = i; break; }
  }
  if (eocd < 0) throw notSimple('no end-of-directory record');
  if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === EOCD_LOCATOR64_SIG) throw notSimple('zip64 archive');
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  if (tail.readUInt16LE(eocd + 4) !== 0 || tail.readUInt16LE(eocd + 6) !== 0) throw notSimple('multi-disk archive');
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw notSimple('zip64 archive');
  const eocdPos = size - tailLen + eocd;
  if (cdOffset + cdSize !== eocdPos) throw notSimple('unexpected data around the directory');
  const comment = Buffer.from(tail.subarray(eocd + 22));
  const cd = Buffer.alloc(cdSize);
  await readAll(fh, cd, cdOffset);
  const records = [];
  for (let p = 0; p < cdSize;) {
    if (p + 46 > cdSize || cd.readUInt32LE(p) !== CD_SIG) throw notSimple('damaged directory');
    const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
    const len = 46 + nameLen + extraLen + commentLen;
    const csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24), offset = cd.readUInt32LE(p + 42);
    if (csize === 0xffffffff || usize === 0xffffffff || offset === 0xffffffff) throw notSimple('zip64 entry');
    records.push({ raw: cd.subarray(p, p + len), name: cd.subarray(p + 46, p + 46 + nameLen).toString('utf8'), offset });
    p += len;
  }
  if (records.length !== count) throw notSimple('directory count mismatch');
  return { records, cdOffset, comment };
}

// What follows the new entry: the old records without their ComicInfo, one for
// the entry whose header is `local`, and the end record.
function newDirectory({ keep, local, at, comment }) {
  const central = Buffer.alloc(46);
  central.writeUInt32LE(CD_SIG, 0);
  central.writeUInt16LE(20, 4); // made by
  local.copy(central, 6, 4, 28); // versions, flags, time, checksum, sizes, name length
  // comment, disk, internal attrs, external attrs: all zero
  central.writeUInt32LE(at, 42);
  const entrySize = DATA_AT + local.readUInt32LE(18);
  const cdParts = [...keep.map((r) => r.raw), central, ENTRY_NAME];
  const cdSize = cdParts.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD_SIG, 0);
  end.writeUInt16LE(keep.length + 1, 8);
  end.writeUInt16LE(keep.length + 1, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(at + entrySize, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...cdParts, end, comment]);
}

// Does the entry really unpack to `data`? The directory may be fine when it is not.
async function entryHolds(fh, record, data) {
  try {
    const head = Buffer.alloc(30);
    await readAll(fh, head, record.offset);
    const method = record.raw.readUInt16LE(10), size = record.raw.readUInt32LE(20);
    if (head.readUInt32LE(0) !== LOCAL_SIG || size > data.length + 1024) return false;
    const packed = Buffer.alloc(size);
    await readAll(fh, packed, record.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28));
    return (method === 8 ? zlib.inflateRawSync(packed, { maxOutputLength: data.length + 1 }) : method === 0 ? packed : Buffer.alloc(0)).equals(data);
  } catch { return false; }
}

export async function writeComicInfoInPlace(cbzPath, xml) {
  const fh = await fs.open(cbzPath, 'r+');
  try {
    const { size } = await fh.stat();
    const { records, comment } = await readDirectory(fh, size);
    const keep = records.filter((r) => !COMICINFO_RE.test(r.name));
    const at = size;

    const data = Buffer.from(xml, 'utf8');
    const crc = crc32(data);
    const old = records.filter((r) => COMICINFO_RE.test(r.name));
    if (old.length === 1 && old[0].name === 'ComicInfo.xml' && old[0].raw.readUInt32LE(16) === crc && old[0].raw.readUInt32LE(24) === data.length
      && await entryHolds(fh, old[0], data)) return; // says this already
    const packed = zlib.deflateRawSync(data);
    const name = ENTRY_NAME;
    const { time, date } = dosDateTime();
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(MARK.length, 28);
    const entryLen = DATA_AT + packed.length;
    const newCdOffset = at + entryLen;
    if (newCdOffset > 0xfffffffe) throw notSimple('archive would need zip64');
    const directory = newDirectory({ keep, local, at, comment });
    if (entryLen + directory.length > RECOVER_TAIL / 2) throw notSimple('very large directory'); // could not be undone after a crash
    const tailBuf = Buffer.concat([local, name, MARK, packed, directory]);
    try {
      // The end record last, once everything it speaks for is on the disk.
      const end = tailBuf.length - 22 - comment.length;
      await writeAll(fh, tailBuf.subarray(0, end), at);
      await fh.sync();
      await writeAll(fh, tailBuf.subarray(end), at + end);
      await fh.sync();
    } catch (e) {
      await fh.truncate(size).catch(() => {}); // a full disk: back to what it was
      throw e;
    }
  } finally {
    await fh.close();
  }
}

/** Cut off a tag that was still being written when the server went down. The
 *  file is then exactly what it was before. Only when the archive is complete
 *  up to a new ComicInfo.xml entry and what follows it is what we write there;
 *  anything else is left alone.
 *  Resolves to true when the file was repaired. */
const RECOVER_TAIL = 8 * 1024 * 1024, RECOVER_AGE_MS = 60_000;
export async function recoverInterruptedTag(file, { minAgeMs = RECOVER_AGE_MS } = {}) {
  if (locks.has(lockKey(file))) return false;
  return withFileLock(file, async () => {
    const fh = await fs.open(file, 'r+').catch(() => null); // a read-only library stays as it is
    if (!fh) return false;
    try {
      const { size, mtimeMs } = await fh.stat();
      if (Date.now() - mtimeMs < minAgeMs) return false; // another program may be writing it
      const start = Math.max(0, size - RECOVER_TAIL);
      const tail = Buffer.alloc(size - start);
      await readAll(fh, tail, start);
      for (let i = tail.length - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) !== EOCD_SIG) continue;
        const end = i + 22 + tail.readUInt16LE(i + 20);
        if (end > tail.length) continue;
        if (end === tail.length) {
          // Complete as it is, unless the end reached the disk and the directory
          // before it did not.
          if (await readDirectory(fh, size).then(() => true, () => false)) return false;
          continue;
        }
        // Not the end of an archive at all? Look further back. If it is, this
        // is the newest whole state, and anything older must not be restored.
        let before;
        try { before = await readDirectory(fh, start + end); } catch { continue; }
        // What follows has to be the beginning of the entry we write.
        const rest = tail.subarray(end);
        // (None of it reached the disk, only the file's new length.)
        if (rest.every((b) => b === 0)) { await fh.truncate(start + end); await fh.sync(); return true; }
        if (!rest.subarray(0, HEAD.length).equals(HEAD.subarray(0, rest.length))) return false;
        if (rest.length > 30) {
          const local = rest.subarray(0, 30);
          if (local.readUInt16LE(26) !== ENTRY_NAME.length || local.readUInt16LE(28) !== MARK.length) return false;
          const named = Buffer.concat([ENTRY_NAME, MARK]);
          if (!rest.subarray(30, DATA_AT).equals(named.subarray(0, rest.length - 30))) return false;
          // Behind the entry only our own directory: never someone's new pages.
          const behind = rest.subarray(DATA_AT + local.readUInt32LE(18));
          const ours = newDirectory({ keep: before.records.filter((r) => !COMICINFO_RE.test(r.name)), local, at: start + end, comment: before.comment });
          // (What did not reach the disk reads as zeros.)
          if (behind.length > ours.length || behind.some((b, n) => b !== ours[n] && b !== 0)) return false;
        }
        await fh.truncate(start + end);
        await fh.sync();
        return true;
      }
      return false;
    } catch { return false; } finally { await fh.close(); }
  });
}
