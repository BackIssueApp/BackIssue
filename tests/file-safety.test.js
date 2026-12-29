// Tagging, converting, renaming and scanning must not lose a comic, or what the
// library knows about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { withFileLock, writeComicInfoInPlace, recoverInterruptedTag } from '../src/cbzTag.js';
import { writeComicInfo, tagCbzBuffer } from '../src/metatagger.js';
import { readArchiveInfo } from '../src/archive.js';
import { convertAllCbr, scanEntireLibrary } from '../src/tools.js';
import { indexFolderForSeries } from '../src/library.js';
import { linkFilesToCv } from '../src/cvmatch.js';
import {
  openDb, upsertSeries, upsertLibraryFile, getLibraryFile, linkFileCvIssue, setFileIssueOverride, getFileIssueOverride,
  moveLibraryFile, upsertCvSeries, upsertCvIssue, setSeriesCv,
} from '../src/db.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'filesafe-'));
const XML = (n) => `<?xml version="1.0"?><ComicInfo><Series>S</Series><Number>${n}</Number></ComicInfo>`;
async function cbz(p, files = { '001.jpg': 'one', '002.jpg': 'two' }) {
  const z = new JSZip();
  for (const [n, b] of Object.entries(files)) z.file(n, b);
  await fs.writeFile(p, await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return p;
}
const old = (p) => fs.utimes(p, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));

test('a tag cut off at any byte is undone and the comic is what it was', async () => {
  const dir = await tmp();
  const p = await cbz(path.join(dir, 'a.cbz'));
  await writeComicInfoInPlace(p, XML(1));
  const before = await fs.readFile(p);
  await writeComicInfoInPlace(p, XML(2));
  const after = await fs.readFile(p);
  assert.ok(after.subarray(0, before.length).equals(before), 'nothing that was there is touched');
  for (let cut = before.length + 1; cut < after.length; cut += 7) {
    await fs.writeFile(p, after.subarray(0, cut)); await old(p);
    const info = await readArchiveInfo(p);
    assert.deepEqual([info.ok, info.pageCount, info.comicInfo?.number], [true, 2, '1'], `cut at ${cut - before.length}`);
    assert.ok((await fs.readFile(p)).equals(before));
  }
  // The end is there, but a part of the directory before it never got to the disk.
  const holed = Buffer.from(after); holed.fill(0, after.length - 90, after.length - 30);
  await fs.writeFile(p, holed); await old(p);
  assert.equal((await readArchiveInfo(p)).comicInfo?.number, '1');
  assert.ok((await fs.readFile(p)).equals(before));
  // Nothing of it got there but the length.
  await fs.writeFile(p, Buffer.concat([before, Buffer.alloc(700)])); await old(p);
  assert.equal((await readArchiveInfo(p)).ok, true);
  assert.ok((await fs.readFile(p)).equals(before));
  // Not while it may still be being written, and never on an archive that is
  // broken in some other way or has other data behind it.
  await fs.writeFile(p, after.subarray(0, before.length + 40));
  assert.equal(await recoverInterruptedTag(p), false);
  const plain = await fs.readFile(await cbz(path.join(dir, 'b.cbz')));
  for (const bad of [plain.subarray(0, plain.length - 30), Buffer.concat([before, Buffer.from('something else entirely, not ours')])]) {
    await fs.writeFile(p, bad); await old(p);
    assert.equal(await recoverInterruptedTag(p), false);
    assert.ok((await fs.readFile(p)).equals(bad));
  }
  // Another program added metadata and then a page, and was cut off: the page stays.
  const mark = after.indexOf(Buffer.from('ComicInfo.xml'), before.length) - 30;
  const entry = after.subarray(mark, mark + 47 + after.readUInt32LE(mark + 18));
  const added = Buffer.concat([before, entry, Buffer.from('PK\x03\x04 a new page')]);
  await fs.writeFile(p, added); await old(p);
  assert.equal(await recoverInterruptedTag(p), false);
  assert.ok((await fs.readFile(p)).equals(added));
  // An entry of another program, whole or cut short: it may be all there is of that metadata.
  const theirs = Buffer.concat([entry.subarray(0, 28), Buffer.from([0, 0]), entry.subarray(30, 43), entry.subarray(47)]);
  for (const part of [theirs, theirs.subarray(0, 60)]) {
    const file = Buffer.concat([before, part]);
    await fs.writeFile(p, file); await old(p);
    assert.equal(await recoverInterruptedTag(p), false);
    assert.ok((await fs.readFile(p)).equals(file));
  }
  await fs.rm(dir, { recursive: true, force: true });
});

test('metadata that is damaged inside the comic is written again', async () => {
  const dir = await tmp(), p = await cbz(path.join(dir, 'a.cbz'));
  await writeComicInfoInPlace(p, XML(1));
  const good = await fs.readFile(p);
  await writeComicInfoInPlace(p, XML(1));
  assert.ok((await fs.readFile(p)).equals(good), 'the same again changes nothing');
  const at = good.lastIndexOf(Buffer.from('ComicInfo.xml'), good.length - 60);
  const bad = Buffer.from(good); bad.fill(0xff, good.indexOf(Buffer.from('ComicInfo.xml')) + 20, good.indexOf(Buffer.from('ComicInfo.xml')) + 40);
  assert.ok(at > 0); await fs.writeFile(p, bad);
  await writeComicInfoInPlace(p, XML(1));
  assert.equal(await (await JSZip.loadAsync(await fs.readFile(p), { checkCRC32: false })).file('ComicInfo.xml').async('string'), XML(1));
  await fs.rm(dir, { recursive: true, force: true });
});

test('two tag jobs on one file at once leave a readable comic', async () => {
  const dir = await tmp();
  const p = await cbz(path.join(dir, 'a.cbz'));
  await Promise.all(Array.from({ length: 12 }, (_, i) => writeComicInfo(p, XML(i))));
  const info = await readArchiveInfo(p);
  assert.deepEqual([info.ok, info.pageCount, info.comicInfo.number], [true, 2, '11']);
  assert.deepEqual(await fs.readdir(dir), ['a.cbz']);
  await fs.rm(dir, { recursive: true, force: true });
});

test('tagging a download carries its pages over as they are packed', async () => {
  const z = new JSZip();
  z.file('001.jpg', 'x'.repeat(5000), { compression: 'DEFLATE' }); z.file('002.jpg', 'y'.repeat(5000), { compression: 'STORE' });
  const out = await JSZip.loadAsync(await tagCbzBuffer(await z.generateAsync({ type: 'nodebuffer' }), XML(1)));
  assert.equal(out.file('001.jpg')._data.compression.magic, '\x08\x00');
  assert.equal(out.file('002.jpg')._data.compression.magic, '\x00\x00');
  assert.equal(await out.file('002.jpg').async('string'), 'y'.repeat(5000));
});

test('Convert CBR keeps both files when the .cbz of that name is another comic', async () => {
  const dir = await tmp();
  const cbr = path.join(dir, 'Saga 003.cbr'), other = await cbz(path.join(dir, 'Saga 003.cbz'));
  await fs.copyFile('tests/fixtures/sample.cbr', cbr);
  const db = openDb(':memory:');
  const sid = upsertSeries(db, { title: 'Saga', url: 'cv:1' });
  for (const p of [cbr, other]) upsertLibraryFile(db, { path: p, dir, name: path.basename(p), size: 1, mtime: 1, valid: 1, series_id: sid });
  const r = await convertAllCbr(db);
  assert.deepEqual([r.deduped, r.converted, r.kept], [0, 0, 1]);
  assert.ok(existsSync(cbr) && existsSync(other) && getLibraryFile(db, cbr));
  await fs.rm(dir, { recursive: true, force: true });
});

test('converting works when the library still lists a .cbz that is gone, and keeps a match made by hand', async () => {
  const dir = await tmp();
  const cbr = path.join(dir, 'Saga 003.cbr'), to = path.join(dir, 'Saga 003.cbz');
  await fs.copyFile('tests/fixtures/sample.cbr', cbr);
  const db = openDb(':memory:');
  const sid = upsertSeries(db, { title: 'Saga', url: 'cv:1' });
  for (const p of [cbr, to]) upsertLibraryFile(db, { path: p, dir, name: path.basename(p), size: 1, mtime: 1, valid: 1, series_id: sid });
  linkFileCvIssue(db, cbr, 77); setFileIssueOverride(db, cbr, 77);
  const r = await convertAllCbr(db);
  assert.deepEqual([r.converted, r.failed], [1, 0]);
  assert.equal(getLibraryFile(db, to).cv_issue_id, 77);
  assert.equal(getFileIssueOverride(db, to), 77);
  assert.equal(getLibraryFile(db, cbr), undefined);
  // Taken over by a file the index had lost, which someone had assigned.
  upsertLibraryFile(db, { path: cbr, dir, name: 'Saga 003.cbr', size: 1, mtime: 1, valid: 1, series_id: sid });
  db.prepare('DELETE FROM library_files WHERE path=?').run(to); setFileIssueOverride(db, to, 78);
  moveLibraryFile(db, cbr, to, { keep: true });
  assert.deepEqual([getFileIssueOverride(db, to), getLibraryFile(db, to).cv_issue_id], [78, 78]);
  // What the converted one was downloaded for is missing again when the copy that stays is another issue.
  upsertLibraryFile(db, { path: cbr, dir, name: 'Saga 003.cbr', size: 1, mtime: 1, valid: 1, series_id: sid });
  db.prepare('UPDATE library_files SET cv_issue_id=77 WHERE path=?').run(cbr);
  db.prepare("INSERT INTO issues (series_id, title, url, status, file_path) VALUES (?, 'x', 'u:77', 'done', ?)").run(sid, cbr);
  moveLibraryFile(db, cbr, to, { keep: true });
  assert.deepEqual(db.prepare("SELECT status, file_path FROM issues WHERE url='u:77'").get(), { status: 'pending', file_path: null });
  // A move onto the same path changes nothing.
  moveLibraryFile(db, to, to);
  assert.ok(getLibraryFile(db, to));
  await fs.rm(dir, { recursive: true, force: true });
});

test('a library folder that is suddenly empty keeps its files on record', async () => {
  const [a, b] = [await tmp(), await tmp()];
  await fs.mkdir(path.join(a, 'X')); await fs.mkdir(path.join(b, 'Y'));
  const one = await cbz(path.join(a, 'X', 'X 001.cbz')); await cbz(path.join(b, 'Y', 'Y 001.cbz'));
  const db = openDb(':memory:');
  await scanEntireLibrary(db, [a, b]);
  assert.ok(getLibraryFile(db, one));
  await fs.rm(path.join(a, 'X'), { recursive: true }); // the drive did not mount
  const r = await scanEntireLibrary(db, [`${a}/../${path.basename(a)}/`, b]); // however the folder is written
  assert.equal(r.unreachableRoots, 1);
  assert.ok(getLibraryFile(db, one));
  // A file deleted from a folder that still has others is forgotten as before.
  await fs.mkdir(path.join(a, 'X')); await cbz(path.join(a, 'X', 'X 002.cbz'));
  await scanEntireLibrary(db, [a, b]);
  assert.equal(getLibraryFile(db, one), undefined);
  for (const d of [a, b]) await fs.rm(d, { recursive: true, force: true });
});

test('a disk error on a file is not taken for a deleted file', async (t) => {
  const dir = await tmp();
  await cbz(path.join(dir, 'S 001.cbz')); const p = await cbz(path.join(dir, 'S 002.cbz'));
  const db = openDb(':memory:');
  const sid = upsertSeries(db, { title: 'S', url: 'cv:1' });
  await indexFolderForSeries({ db, dir, seriesId: sid });
  const elsewhere = path.join(dir, 'sub', 'S 003.cbz');
  upsertLibraryFile(db, { path: elsewhere, dir, name: 'S 003.cbz', size: 1, mtime: 1, valid: 1, series_id: sid });
  const real = fs.stat;
  t.mock.method(fs, 'stat', (f, ...a) => (String(f) === elsewhere ? Promise.reject(Object.assign(new Error('i/o'), { code: 'EIO' })) : real.call(fs, f, ...a)));
  await indexFolderForSeries({ db, dir, seriesId: sid });
  assert.ok(getLibraryFile(db, elsewhere));
  t.mock.restoreAll();
  await indexFolderForSeries({ db, dir, seriesId: sid });
  assert.equal(getLibraryFile(db, elsewhere), undefined);
  assert.ok(getLibraryFile(db, p));
  await fs.rm(dir, { recursive: true, force: true });
});

test('a single manga chapter is not linked to the volume of the same number', () => {
  const db = openDb(':memory:');
  const sid = upsertSeries(db, { title: 'Naruto', url: 'cv:5' });
  db.prepare("UPDATE series SET type='manga' WHERE id=?").run(sid);
  setSeriesCv(db, sid, 5, { locked: 0 });
  upsertCvSeries(db, { id: 5, name: 'Naruto', start_year: '1999', count_of_issues: 3 });
  for (const n of [1, 2, 3]) upsertCvIssue(db, { id: 50 + n, cv_series_id: 5, number: String(n), name: n === 3 ? 'Chapter 3' : n === 2 ? 'The Final Chapter' : `Volume ${n}` });
  const at = (name, extra = {}) => { upsertLibraryFile(db, { path: `/n/${name}`, dir: '/n', name, size: 1, mtime: 1, valid: 1, series_id: sid, ...extra }); return `/n/${name}`; };
  const vol = at('Naruto v01 (c001-007).cbz'), ch = at('Naruto c002.cbz'), sharp = at('Naruto Chapter #1.cbz'), named = at('Naruto Ch. 3.cbz'), hand = at('Naruto c001.cbz'), stale = at('Naruto c001 (b).cbz');
  setFileIssueOverride(db, hand, 51);
  linkFilesToCv(db, sid, 5);
  assert.equal(getLibraryFile(db, sharp).cv_issue_id, null);
  assert.deepEqual([vol, ch, named, hand, stale].map((p) => getLibraryFile(db, p).cv_issue_id), [51, null, 53, 51, null]);
});

test('Convert CBR only drops the .cbr when the pages of the .cbz are really good', async () => {
  const dir = await tmp();
  const cbr = path.join(dir, 'Saga 003.cbr'), to = path.join(dir, 'Saga 003.cbz');
  const db = openDb(':memory:');
  const sid = upsertSeries(db, { title: 'Saga', url: 'cv:1' });
  await fs.copyFile('tests/fixtures/sample.cbr', cbr);
  upsertLibraryFile(db, { path: cbr, dir, name: 'Saga 003.cbr', size: 1, mtime: 1, valid: 1, series_id: sid });
  await convertAllCbr(db);
  const good = await fs.readFile(to);
  const row = (p) => upsertLibraryFile(db, { path: p, dir, name: path.basename(p), size: 1, mtime: 1, valid: 1, series_id: sid });
  await fs.copyFile('tests/fixtures/sample.cbr', cbr); row(cbr);
  // One flipped bit in a stored page: the directory still says all is well.
  const z = await JSZip.loadAsync(good);
  const page = Object.values(z.files).find((f) => /\.(jpe?g|png|webp|gif)$/i.test(f.name));
  const bytes = await page.async('nodebuffer');
  const stored = await z.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
  const bad = Buffer.from(stored); bad[stored.indexOf(bytes) + bytes.length - 1] ^= 1;
  await fs.writeFile(to, bad);
  assert.equal((await convertAllCbr(db)).deduped, 0);
  assert.ok(existsSync(cbr));
  // Assigned to different issues by hand: both stay. Only one assigned: it carries over.
  await fs.writeFile(to, stored);
  setFileIssueOverride(db, cbr, 77); setFileIssueOverride(db, to, 78);
  assert.equal((await convertAllCbr(db)).kept, 1);
  db.prepare('DELETE FROM file_issue_overrides WHERE path=?').run(to);
  linkFileCvIssue(db, cbr, 77);
  assert.equal((await convertAllCbr(db)).deduped, 1);
  assert.equal(existsSync(cbr), false);
  assert.deepEqual([getFileIssueOverride(db, to), getLibraryFile(db, to).cv_issue_id], [77, 77]);
  // A match left by a file that is gone does not stick to the next one.
  row(cbr); moveLibraryFile(db, cbr, to);
  assert.equal(getFileIssueOverride(db, to) ?? null, null);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a comic that can not be opened just after it was written is read again', async () => {
  const dir = await tmp(), db = openDb(':memory:');
  const sid = upsertSeries(db, { title: 'X', url: 'cv:1' });
  const p = path.join(dir, 'X 001.cbz');
  await fs.writeFile(p, 'not finished');
  await indexFolderForSeries({ db, dir, seriesId: sid });
  assert.deepEqual([getLibraryFile(db, p).valid, getLibraryFile(db, p).mtime], [0, 0]);
  await old(p); await indexFolderForSeries({ db, dir, seriesId: sid });
  assert.ok(getLibraryFile(db, p).mtime > 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a comic read while it is being tagged is not taken for a damaged one', async () => {
  const dir = await tmp(); const p = await cbz(path.join(dir, 'S 001.cbz'));
  const whole = await fs.readFile(p);
  let half; const written = new Promise((r) => { half = r; });
  const tag = withFileLock(p, async () => {
    await fs.writeFile(p, Buffer.concat([whole, Buffer.from('PK')])); half();
    await new Promise((r) => setTimeout(r, 150));
    await fs.writeFile(p, whole);
  });
  await written;
  assert.equal((await readArchiveInfo(p)).ok, true);
  await tag; await fs.rm(dir, { recursive: true, force: true });
});
