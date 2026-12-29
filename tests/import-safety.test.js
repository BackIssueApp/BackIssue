// A finished download must never cost the user something they had: another
// job's file, a good copy replaced by a broken one, or the only copy of a pack.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { PDFDocument } from 'pdf-lib';
import config from '../src/config.js';
import { importCompleted } from '../src/sources/usenet.js';
import { findReportedPath } from '../src/paths.js';
import { epubToCbz } from '../src/cbzconvert.js';
import { readArchiveInfo, tempNameFor, unwrapNestedBuffer, unwrapNestedArchive, zipIsWhole, verifyArchive } from '../src/archive.js';
import { writeSidecar } from '../src/metatagger.js';
import { crc32 } from '../src/cbzTag.js';
import { finalizeComic, finishImport, reconcileDownloading, targetPath } from '../src/downloader.js';
import { processPack } from '../src/pack.js';
import { createDownloadMonitor } from '../src/downloadmonitor.js';
import { makeNzbClient } from '../src/nzbclients.js';
import { removeExtraCopies, removeSupersededFiles, indexDownloadedFile } from '../src/library.js';
import { TEMP_FILE_RE } from '../src/tools.js';
import { entryReader } from '../src/zipread.js';
import { moveToFreeName } from '../src/claims.js';
import { pdfToCbz } from '../src/cbzconvert.js';
import { assertUnpacks } from '../src/zipread.js';
import { rarInfo, toArrayBuffer } from '../src/rarOps.js';
import {
  openDb, upsertSeries, setSeriesCv, setFollowed, setSeriesPath, upsertCvSeries, upsertCvIssue, upsertLibraryFile, linkFileCvIssue,
  pruneLibraryFiles, librarySnapshot, ensureCvIssueRow, getIssueById, getSeriesById, recordGrab, setIssueStatus, policyWants, isCorruptContentError
} from '../src/db.js';

const JPG = Buffer.from([0xff, 0xd8, 0xff, 1]);
const tmp = (p = 'impsafe-') => fs.mkdtemp(path.join(os.tmpdir(), p));
const zipOf = async (files) => {
  const z = new JSZip();
  for (const [n, b] of Object.entries(files)) z.file(n, b);
  return z.generateAsync({ type: 'nodebuffer' });
};
const cbzAt = async (p, files = { '001.jpg': JPG }) => { await fs.writeFile(p, await zipOf(files)); return p; };
const pdf = async () => { const d = await PDFDocument.create(); d.addPage(); return Buffer.from(await d.save({ useObjectStreams: false })); };

async function nova({ dir = null } = {}) {
  const lib = dir || await tmp('implib-');
  const db = openDb(':memory:');
  const add = (cv, year, ids) => {
    const id = upsertSeries(db, { title: `Nova (${year})`, url: `cv:${cv}` });
    setSeriesCv(db, id, cv, { locked: 0 });
    setFollowed(db, id, 1);
    upsertCvSeries(db, { id: cv, name: 'Nova', publisher: 'Marvel', start_year: String(year), count_of_issues: ids.length });
    ids.forEach((cid, i) => upsertCvIssue(db, { id: cid, cv_series_id: cv, number: String(i + 1), name: `n${i + 1}`, cover_date: `${year}-05-01` }));
    db.prepare('UPDATE series SET path=? WHERE id=?').run(path.join(lib, String(year)), id);
    return id;
  };
  return { db, lib, add };
}

test('a download whose reported path is gone never imports a neighbour', async () => {
  const dir = await tmp();
  await cbzAt(path.join(dir, 'Other.cbz'));
  await assert.rejects(() => importCompleted(path.join(dir, 'Nova.cbz'), 'Nova'), /can't read completed download/);
  // Another issue of the same series is a neighbour too.
  await cbzAt(path.join(dir, 'Blüdwire 002.cbz'));
  await assert.rejects(() => importCompleted(path.join(dir, 'Bl?dwire 001.cbz'), 'Bludwire 001'), /can't read/);
  // The one file that is plainly the same name is found.
  await cbzAt(path.join(dir, 'Blüdwire 001.cbz'));
  assert.equal(path.basename((await importCompleted(path.join(dir, 'Bldwire 001.cbz'), 'x')).srcPath), 'Blüdwire 001.cbz');
  // "B?t" is not "Boat", and two candidates are one too many.
  await cbzAt(path.join(dir, 'Boat 001.cbz'));
  assert.equal(await findReportedPath(path.join(dir, 'B?t 001.cbz')), null);
  await cbzAt(path.join(dir, 'Bät 001.cbz'));
  assert.equal(path.basename(await findReportedPath(path.join(dir, 'B?t 001.cbz'))), 'Bät 001.cbz');
  assert.equal(path.basename(await findReportedPath(path.join(dir, 'BÃ¤t 001.cbz'))), 'Bät 001.cbz');
  assert.equal(await findReportedPath(path.join(dir, 'Böt 001.cbz')), null);
  await cbzAt(path.join(dir, 'Böt 001.cbz'));
  assert.equal(await findReportedPath(path.join(dir, 'B?t 001.cbz')), null);
  // "1.1" is not "11", and "-1" is not "1".
  await cbzAt(path.join(dir, 'Nova 11.cbz')); await cbzAt(path.join(dir, 'Nova 1.cbz'));
  assert.equal(await findReportedPath(path.join(dir, 'Nova 1.1.cbz')), null);
  assert.equal(await findReportedPath(path.join(dir, 'Nova -1.cbz')), null);
  assert.equal(path.basename(await findReportedPath(path.join(dir, 'Nova_11.cbz'))), 'Nova 11.cbz');
  // Names with no Latin letters fold to nothing but their number: not enough.
  await cbzAt(path.join(dir, 'ワンピース 01.cbz'));
  assert.equal(await findReportedPath(path.join(dir, '進撃の巨人 01.cbz')), null);
  // The job's own folder is searched when the file in it can't be named.
  const job = path.join(dir, 'Some Release 003'); await fs.mkdir(job);
  await cbzAt(path.join(job, 'x.cbz'));
  assert.equal(path.basename((await importCompleted(path.join(job, '???.cbz'), 'Some.Release.003')).srcPath), 'x.cbz');
  await fs.rm(dir, { recursive: true, force: true });
});

test('a cover beside a book that would not open is not imported as the comic', async () => {
  const dir = await tmp();
  await fs.writeFile(path.join(dir, 'book.epub'), await zipOf({ 'META-INF/container.xml': '<x/>' }));
  await fs.writeFile(path.join(dir, 'cover.jpg'), JPG);
  await fs.writeFile(path.join(dir, 'page.jpg'), JPG);
  await assert.rejects(() => importCompleted(dir, 'Manga v01'), /EPUB/);
  await fs.rm(path.join(dir, 'book.epub')); await fs.rm(path.join(dir, 'page.jpg'));
  await assert.rejects(() => importCompleted(dir, 'Manga v01'), /no comic archive or page images/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('an EPUB from a direct source is converted or refused, never saved as .cbz', async () => {
  const dir = await tmp();
  const was = config.convertToCbz;
  try {
    config.convertToCbz = false;
    const epub = await zipOf({ mimetype: 'application/epub+zip', 'META-INF/container.xml': '<x/>', 'OEBPS/1.jpg': JPG });
    await assert.rejects(() => finalizeComic({ buffer: epub, issue: { issue_number: '1' }, seriesTitle: 'M', seriesPath: dir }), (e) => e.noRetry && /turned off/.test(e.message));
    assert.deepEqual(await fs.readdir(dir), []);
  } finally { config.convertToCbz = was; await fs.rm(dir, { recursive: true, force: true }); }
});

test('a PDF that was cut short is not a readable comic and replaces nothing', async () => {
  const dir = await tmp();
  const whole = await pdf();
  const at = path.join(dir, 'a.pdf');
  await fs.writeFile(at, whole);
  assert.equal((await readArchiveInfo(at)).ok, true);
  const revised = Buffer.concat([whole, Buffer.from('\n9 0 obj\n<< /Type /Page >>\nendobj\nstartxref\n12')]);
  for (const bad of [Buffer.from('%PDF-1.7\n'), whole.subarray(0, Math.floor(whole.length * 0.7)), whole.subarray(0, whole.length - 8), revised]) {
    await fs.writeFile(at, bad);
    assert.equal((await readArchiveInfo(at)).ok, false);
  }
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11]);
  const folder = path.join(lib, '1976'); await fs.mkdir(folder);
  const old = await cbzAt(path.join(folder, 'Nova V1976 #001.cbz'));
  upsertLibraryFile(db, { path: old, dir: folder, name: path.basename(old), size: 1, mtime: 1, valid: 1, series_id: sid });
  linkFileCvIssue(db, old, 11);
  const issue = getIssueById(db, ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 11, number: '1', title: 'Nova #1' }));
  const ic = { series: getSeriesById(db, sid), seriesTitle: 'Nova', seriesYear: '1976', seriesPath: folder };
  await assert.rejects(() => finishImport(db, { issue, ic, fetched: { buffer: Buffer.from('%PDF-1.7\n') }, source: 't' }), /incomplete PDF/);
  assert.equal(existsSync(old), true);
  assert.deepEqual(await fs.readdir(folder), [path.basename(old)]);
  await fs.rm(dir, { recursive: true, force: true }); await fs.rm(lib, { recursive: true, force: true });
});

test('two downloads finishing together with one target name keep both files', async () => {
  const dir = await tmp();
  const was = config.renameDownloads;
  try {
    config.renameDownloads = false;
    const [a, b] = [await tmp(), await tmp()];
    await cbzAt(path.join(a, 'Issue.cbz'), { 'a.jpg': JPG }); await cbzAt(path.join(b, 'Issue.cbz'), { 'b.jpg': JPG });
    const issue = (n) => ({ issue_number: n, url: 'https://x/123' });
    const out = await Promise.all([a, b, a].map((d, i) => finalizeComic({ srcPath: path.join(d, 'Issue.cbz'), issue: issue(String(i)), seriesTitle: 'S', seriesPath: dir })));
    assert.equal(new Set(out.map((r) => r.path)).size, 3);
    assert.equal((await fs.readdir(dir)).length, 3);
    // Temp names differ per writer and are still swept when stranded.
    assert.notEqual(tempNameFor('/x/a.cbz'), tempNameFor('/x/a.cbz'));
    assert.match(path.basename(tempNameFor('/x/a.cbz')), TEMP_FILE_RE);
    await Promise.all([a, b].map((d) => fs.rm(d, { recursive: true, force: true })));
  } finally { config.renameDownloads = was; await fs.rm(dir, { recursive: true, force: true }); }
});

test('a download whose own metadata names another number keeps the older copy', async () => {
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11, 12]);
  const folder = path.join(lib, '1976'); await fs.mkdir(folder);
  const old = await cbzAt(path.join(folder, 'Nova V1976 #001.cbz'));
  upsertLibraryFile(db, { path: old, dir: folder, name: path.basename(old), size: 1, mtime: 1, valid: 1, series_id: sid });
  linkFileCvIssue(db, old, 11);
  const issue = getIssueById(db, ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 11, number: '1', title: 'Nova #1' }));
  const ic = { series: getSeriesById(db, sid), seriesTitle: 'Nova', seriesYear: '1976', seriesPath: folder,
    comicInfoXml: '<ComicInfo><Series>Nova</Series><Number>1</Number></ComicInfo>' };
  const get = (n) => zipOf({ '001.jpg': JPG, 'ComicInfo.xml': `<ComicInfo><Series>Nova</Series><Number>${n}</Number></ComicInfo>` });
  await finishImport(db, { issue, ic, fetched: { buffer: await get(2) }, source: 't' });
  assert.equal(existsSync(old), true);
  assert.equal((await fs.readdir(folder)).length, 2);
  // Another run of the series, another catalog id and a tag too large to read
  // all leave the old copy alone as well.
  for (const xml of ['<Number>1</Number><Volume>2013</Volume>', '<Number>1</Number><Notes>[CVDB999]</Notes>', '<Number>1</Number><Web>https://x.test/nova/4050-777/</Web>', `<Number>1</Number><Summary>${'x'.repeat(9 << 20)}</Summary>`]) {
    const z = new JSZip(); z.file('001.jpg', JPG); z.file('ComicInfo.xml', `<ComicInfo><Series>Nova</Series>${xml}</ComicInfo>`);
    await finishImport(db, { issue, ic, fetched: { buffer: await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) }, source: 't' });
    assert.equal(existsSync(old), true, xml.slice(0, 60));
  }
  // Pages that differ from their checksums: imported, but not in its place.
  const hurt = await get(1); hurt[hurt.indexOf(JPG) + 3] ^= 0xff;
  await finishImport(db, { issue, ic, fetched: { buffer: hurt }, source: 't' });
  assert.equal(existsSync(old), true);
  // An id that fits does not outweigh a number that does not.
  const both = await zipOf({ '001.jpg': JPG, 'ComicInfo.xml': '<ComicInfo><Series>Nova</Series><Number>2</Number><Notes>[CVDB11]</Notes></ComicInfo>' });
  await finishImport(db, { issue, ic, fetched: { buffer: both }, source: 't' });
  assert.equal(existsSync(old), true);
  // Nor does a second tag in the same file, or one on the archive around it.
  const tag = (n) => `<ComicInfo><Series>Nova</Series><Number>${n}</Number></ComicInfo>`;
  const pair = await zipOf({ '001.jpg': JPG, 'ComicInfo.xml': tag(1), 'more/ComicInfo.xml': tag(2) });
  const around = await zipOf({ 'in.cbz': await get(1), 'ComicInfo.xml': tag(2) });
  for (const buffer of [pair, around]) { await finishImport(db, { issue, ic, fetched: { buffer }, source: 't' }); assert.equal(existsSync(old), true); }
  // Nor does "Remove duplicates" pick one of those over it later.
  assert.equal((await removeExtraCopies(db, sid)).removed, 0);
  assert.equal(existsSync(old), true);
  // The right book does replace it. The nine in doubt stay for the user to judge.
  const good = await finishImport(db, { issue, ic, fetched: { buffer: await get(1) }, source: 't' });
  assert.equal(good.path, old, 'under the clean name');
  assert.equal(existsSync(good.path), true);
  assert.equal((await fs.readdir(folder)).length, 10);
  await fs.rm(lib, { recursive: true, force: true });
});

test('a sidecar library never puts one comic\'s metadata on another', async () => {
  const dir = await tmp();
  const was = config.renameDownloads;
  config.renameDownloads = false;
  try {
    const src = await tmp();
    await cbzAt(path.join(src, 'Issue.cbz')); await fs.copyFile('tests/fixtures/sample.cbr', path.join(src, 'Issue.cbr'));
    const out = await Promise.all(['cbz', 'cbr'].map((ext, i) => finalizeComic({
      srcPath: path.join(src, `Issue.${ext}`), format: ext, issue: { issue_number: String(i), url: '' }, seriesTitle: 'S', seriesPath: dir, tagPlacement: 'sidecar',
      comicInfoXml: `<ComicInfo><Number>${i}</Number></ComicInfo>` })));
    for (const [i, r] of out.entries()) assert.match(await fs.readFile(r.path.replace(/\.[^.]+$/, '.xml'), 'utf8'), new RegExp(`<Number>${i}<`));
    await fs.rm(src, { recursive: true, force: true });
  } finally { config.renameDownloads = was; await fs.rm(dir, { recursive: true, force: true }); }
});

test('a new comic does not share the metadata file of one with the same name', async () => {
  const dir = await tmp();
  const was = config.renameDownloads;
  config.renameDownloads = false;
  try {
    const src = await tmp();
    await fs.copyFile('tests/fixtures/sample.cbr', path.join(dir, 'Issue.CBR'));
    await cbzAt(path.join(src, 'Issue.cbz'));
    const r = await finalizeComic({ srcPath: path.join(src, 'Issue.cbz'), issue: { issue_number: '1', url: '' }, seriesTitle: 'S', seriesPath: dir, tagPlacement: 'sidecar', comicInfoXml: '<ComicInfo><Number>1</Number></ComicInfo>' });
    assert.equal(path.basename(r.path), 'Issue (2).cbz');
    assert.equal(existsSync(path.join(dir, 'Issue.xml')), false);
    await fs.rm(src, { recursive: true, force: true });
  } finally { config.renameDownloads = was; await fs.rm(dir, { recursive: true, force: true }); }
});

test('a .cbr with damaged pages is refused in a sidecar library too', async () => {
  const dir = await tmp();
  try {
    const cbr = await fs.readFile('tests/fixtures/sample.cbr');
    const bad = Buffer.from(cbr);
    // Everything between the first header and the end of the archive.
    for (let i = Math.floor(bad.length * 0.45); i < bad.length * 0.5; i++) bad[i] ^= 0x5a;
    await fs.writeFile(path.join(dir, 'x.cbr'), bad);
    await assert.rejects(() => importCompleted(path.join(dir, 'x.cbr'), 'x', { keepRar: true }));
    await assert.rejects(() => finalizeComic({ buffer: bad, issue: { issue_number: '1', url: '' }, seriesTitle: 'S', seriesPath: path.join(dir, 'lib'), tagPlacement: 'sidecar' }));
    assert.equal(existsSync(path.join(dir, 'lib')), false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('entries that unpack to something huge are refused, not unpacked', async () => {
  const huge = Buffer.alloc(300 << 20);
  const z = new JSZip();
  z.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>');
  z.file('c.opf', '<package><manifest><item id="a" href="a.jpg" media-type="image/jpeg"/></manifest><spine><itemref idref="a"/></spine></package>');
  z.file('a.jpg', huge);
  const epub = await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 1 } });
  assert.match((await epubToCbz(epub)).reason, /too large to unpack/);
  const w = new JSZip(); w.file('inner.cbz', huge);
  const wrapped = await w.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 1 } });
  await assert.rejects(() => unwrapNestedBuffer(wrapped), /too large to unpack/);
});

test('a CBZ whose pages can\'t be unpacked is refused, whatever its directory says', async () => {
  const z = new JSZip(); z.file('001.jpg', 'x'.repeat(5000));
  const buf = await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  buf.fill(0xff, 40, 50);
  const dir = await tmp();
  await assert.rejects(() => finalizeComic({ buffer: buf, issue: { issue_number: '1', url: '' }, seriesTitle: 'S', seriesPath: path.join(dir, 'x') }), /corrupt archive: 001\.jpg/);
  assert.equal(existsSync(path.join(dir, 'x')), false);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a CBZ that unpacks to far more than its size is refused as a whole', async () => {
  const z = new JSZip(); const blob = Buffer.alloc(90 << 20);
  for (let i = 0; i < 4; i++) z.file(`${i}.jpg`, blob);
  await assert.rejects(async () => zipIsWhole(await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 1 } })), /too large to unpack/);
});

test('unwrapping keeps a file whose metadata can not be read', async () => {
  const dir = await tmp(); const p = path.join(dir, 'a.cbz');
  const z = new JSZip(); z.file('in.cbz', await zipOf({ '001.jpg': JPG })); z.file('ComicInfo.xml', 'x'.repeat(9 << 20));
  const bytes = await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  await fs.writeFile(p, bytes);
  assert.equal((await unwrapNestedArchive(p)).unwrapped, false);
  assert.ok((await fs.readFile(p)).equals(bytes));
  await fs.rm(dir, { recursive: true, force: true });
});

test('a PDF is only called empty when a parser says so', async () => {
  const dir = await tmp();
  const make = async (pages) => { const d = await PDFDocument.create(); if (pages) d.addPage([10, 10]); return Buffer.from(await d.save({ useObjectStreams: false, addDefaultPage: false })); };
  const odd = path.join(dir, 'odd.pdf');
  await fs.writeFile(odd, (await make(1)).toString('latin1').replace(/\/Type \/Page\b/, '/Type%c\n/Page'), 'latin1');
  assert.equal((await readArchiveInfo(odd)).ok, true);
  const empty = path.join(dir, 'empty.pdf'); await fs.writeFile(empty, await make(0));
  assert.match((await readArchiveInfo(empty)).error, /no pages/);
  const packed = await PDFDocument.create();
  await fs.writeFile(empty, await packed.save({ useObjectStreams: true, addDefaultPage: false }));
  assert.match((await readArchiveInfo(empty)).error, /no pages/, 'also when its objects are packed');
  packed.addPage(); await fs.writeFile(empty, await packed.save({ useObjectStreams: true }));
  assert.equal((await readArchiveInfo(empty)).pageCount, 1);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a pack is kept while the library copy can not be looked at', async () => {
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11, 12]);
  const at = path.join(lib, 'gone', 'x.cbz');
  upsertLibraryFile(db, { path: at, dir: path.dirname(at), name: 'x.cbz', size: 1, mtime: 1, valid: 1, series_id: sid });
  linkFileCvIssue(db, at, 11);
  const dir = await tmp(); await cbzAt(path.join(dir, 'Nova 001 (1976).cbz'));
  const run = () => processPack(db, { dir, scope: { type: 'series', seriesId: sid }, dryRun: true });
  const off = await run();
  assert.equal(off.failed, 1); assert.match(off.details[0].reason, /can not be read or/);
  await fs.mkdir(path.dirname(at));
  assert.equal((await run()).imported, 1, 'the folder is there and the file is not');
  await cbzAt(at);
  assert.equal((await run()).failed, 1, 'another size is another file');
  db.prepare('UPDATE library_files SET size=?').run((await fs.stat(at)).size);
  assert.equal((await run()).skipped, 1);
  await fs.writeFile(at, '');
  assert.equal((await run()).failed, 1, 'a file that was emptied since is no copy');
  await fs.rm(at); await fs.mkdir(at);
  assert.equal((await run()).failed, 1, 'nor is a folder of that name');
  await fs.rm(dir, { recursive: true, force: true }); await fs.rm(lib, { recursive: true, force: true });
});

test('a file whose check breaks off stays in doubt', async () => {
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11, 12]);
  const p = await cbzAt(path.join(lib, 'a.cbz'));
  db.exec("CREATE TRIGGER stop BEFORE UPDATE OF series_id ON library_files BEGIN SELECT RAISE(ABORT, 'stop'); END");
  await assert.rejects(indexDownloadedFile(db, { path: p, seriesId: sid, cvIssueId: 11 }), /stop/);
  assert.equal(db.prepare('SELECT doubtful FROM library_files').get().doubtful, 1);
  db.exec('DROP TRIGGER stop');
  assert.equal(await indexDownloadedFile(db, { path: p, seriesId: sid, cvIssueId: 11 }), true);
  assert.equal(db.prepare('SELECT doubtful FROM library_files').get().doubtful, 0);
  await fs.rm(lib, { recursive: true, force: true });
});

test('a weekly pack replaces a missing copy of an issue the policy covers', async () => {
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11, 12]);
  db.prepare("UPDATE series SET monitor='new', monitor_from='1' WHERE id=?").run(sid);
  assert.equal(policyWants(db, sid, 11), true);
  upsertLibraryFile(db, { path: path.join(lib, 'x.cbz'), dir: lib, name: 'x.cbz', size: 1, mtime: 1, valid: 1, series_id: sid });
  linkFileCvIssue(db, path.join(lib, 'x.cbz'), 11);
  assert.equal(policyWants(db, sid, 11), true, 'owned or not');
  await fs.rm(lib, { recursive: true, force: true });
});

test('the total limit of an entry reader holds for reads made at once', async () => {
  const zip = await JSZip.loadAsync(await zipOf({ a: 'x'.repeat(60), b: 'y'.repeat(60), c: 'z' }));
  const read = entryReader({ perEntry: 100, total: 100 });
  const out = await Promise.allSettled(['a', 'b', 'c'].map((n) => read(zip.file(n))));
  assert.deepEqual(out.map((o) => o.status), ['fulfilled', 'rejected', 'fulfilled']);
});

test('a sidecar library keeps the .cbr it downloaded', async () => {
  const dir = await tmp();
  const cbr = path.join(dir, 'x.cbr');
  await fs.copyFile('tests/fixtures/sample.cbr', cbr);
  assert.deepEqual(await importCompleted(dir, 'x', { keepRar: true }), { srcPath: cbr, format: 'cbr', verified: true });
  assert.equal((await importCompleted(dir, 'x')).format, 'cbz');
  await fs.rm(dir, { recursive: true, force: true });
});

test('recovery after a restart does not take the old copy for the new download', async () => {
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11]);
  const folder = path.join(lib, '1976'); await fs.mkdir(folder);
  const id = ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 11, number: '1', title: 'Nova #1' });
  const at = targetPath('Nova', { ...getIssueById(db, id), cover_date: '1976-05-01' }, 'cbz', '1976', folder, 'comic');
  await cbzAt(at);
  setIssueStatus(db, id, 'downloading');
  await reconcileDownloading(db);
  assert.equal(getIssueById(db, id).status, 'done', 'a finished file nobody indexed yet is the new download');
  upsertLibraryFile(db, { path: at, dir: folder, name: path.basename(at), size: 1, mtime: 1, valid: 1, series_id: sid });
  setIssueStatus(db, id, 'downloading');
  await reconcileDownloading(db);
  assert.equal(getIssueById(db, id).status, 'queued');
  await fs.rm(lib, { recursive: true, force: true });
});

test('a weekly pack files an issue under the run its year belongs to', async () => {
  const { db, lib, add } = await nova();
  add(100, 1976, [11]); const newer = add(200, 2013, [21]);
  const dir = await tmp();
  await cbzAt(path.join(dir, 'Nova 001 (2013) (digital).cbz'));
  const run = () => processPack(db, { dir, scope: { type: 'collection' }, cvClient: () => { throw new Error('off'); } });
  let r = await run();
  assert.equal(r.imported, 1, JSON.stringify(r.details));
  assert.deepEqual(db.prepare('SELECT series_id s, cv_issue_id c FROM library_files').all(), [{ s: newer, c: 21 }]);
  // The right run's catalog can lack the new issue until it is refreshed.
  await fs.rename(path.join(dir, 'Nova 001 (2013) (digital).cbz'), path.join(dir, 'Nova 002 (2013).cbz')).catch(() => {});
  await cbzAt(path.join(dir, 'Nova 002 (2013).cbz'));
  upsertCvIssue(db, { id: 12, cv_series_id: 100, number: '2', name: 'x', cover_date: '1976-06-01' });
  r = await processPack(db, { dir, scope: { type: 'collection' }, cvClient: () => { throw new Error('off'); },
    refreshVolume: async (id) => { if (id === newer) upsertCvIssue(db, { id: 22, cv_series_id: 200, number: '2', name: 'y', cover_date: '2013-06-01' }); } });
  assert.equal(db.prepare('SELECT series_id s FROM library_files WHERE cv_issue_id=22').get()?.s, newer, JSON.stringify(r.details));
  // No year, or a year neither run has: left alone.
  await fs.rm(dir, { recursive: true, force: true }); await fs.mkdir(dir);
  await cbzAt(path.join(dir, 'Nova 001.cbz')); await cbzAt(path.join(dir, 'Nova 001 (1999).cbz'));
  r = await run();
  assert.equal(r.unmatched, 2, JSON.stringify(r.details));
  await fs.rm(dir, { recursive: true, force: true }); await fs.rm(lib, { recursive: true, force: true });
});

test('a weekly pack leaves out issues the user does not monitor', async () => {
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11, 12, 13]);
  db.prepare("UPDATE series SET monitor='new', monitor_from='2' WHERE id=?").run(sid);
  db.prepare("INSERT INTO issue_picks (series_id, cv_issue_id, want) VALUES (?,?,0)").run(sid, 13);
  const dir = await tmp();
  for (const n of [1, 2, 3]) await cbzAt(path.join(dir, `Nova 00${n} (1976).cbz`));
  const weekly = await processPack(db, { dir, scope: { type: 'collection' }, dryRun: true });
  assert.equal(weekly.imported, 1, JSON.stringify(weekly.details));
  const asked = await processPack(db, { dir, scope: { type: 'series', seriesId: sid }, dryRun: true });
  assert.equal(asked.imported, 3, 'a pack grabbed for the series brings everything');
  await fs.rm(dir, { recursive: true, force: true }); await fs.rm(lib, { recursive: true, force: true });
});

// A SABnzbd that holds one finished job.
async function withSab(dir, fn) {
  const saved = { ...config }, fetchWas = globalThis.fetch;
  const calls = []; const state = { slots: [{ nzo_id: 'n1', category: config.nzbCategory, status: 'Completed', name: 'Pack', storage: dir }] };
  Object.assign(config, { nzbClient: 'sabnzbd', nzbClientHost: 'h', nzbClientPort: 1, usenetCompleteDir: '', usenetCompleteDirRemote: '', convertToCbz: false });
  globalThis.fetch = async (u) => {
    calls.push(String(u));
    return new Response(JSON.stringify(/mode=history/.test(u) ? { history: { slots: state.slots } } : { queue: { slots: [] } }));
  };
  try { await fn({ calls, state }); }
  finally { globalThis.fetch = fetchWas; for (const k of Object.keys(saved)) config[k] = saved[k]; }
}

test('a pack is only deleted from the client once everything wanted was imported', async () => {
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11, 12]);
  const dir = await tmp();
  await withSab(dir, async ({ calls }) => {
    const grab = () => recordGrab(db, { issueId: 0, kind: 'pack', seriesId: sid, source: 'usenet', client: 'sabnzbd', downloadId: 'n1', category: config.nzbCategory, title: 'Nova pack' });
    const events = []; const mon = createDownloadMonitor({ db, onProgress: (e) => events.push(e) });
    const deleted = () => calls.some((c) => /name=delete/.test(c));
    const last = () => db.prepare('SELECT status, error FROM grabs ORDER BY id DESC').get();
    // Nothing imported.
    await fs.writeFile(path.join(dir, 'Nova 001.epub'), 'x');
    grab(); await mon.tick();
    assert.equal(last().status, 'failed'); assert.match(last().error, /left in the client/); assert.equal(deleted(), false);
    // Nothing in it could be placed.
    await fs.rm(path.join(dir, 'Nova 001.epub')); await cbzAt(path.join(dir, 'Nova 099.cbz'));
    grab(); await mon.tick();
    assert.equal(last().status, 'failed'); assert.equal(deleted(), false);
    await fs.rm(path.join(dir, 'Nova 099.cbz')); await fs.writeFile(path.join(dir, 'Nova 001.epub'), 'x');
    // Part of it imported.
    await cbzAt(path.join(dir, 'Nova 002 (1976).cbz'));
    grab(); await mon.tick();
    assert.equal(last().status, 'imported'); assert.match(last().error, /1 of 2/); assert.equal(deleted(), false);
    // An empty folder is not a finished import.
    await fs.rm(path.join(dir, 'Nova 001.epub')); await fs.rename(path.join(dir, 'Nova 002 (1976).cbz'), path.join(lib, 'keep.cbz'));
    grab(); await mon.tick();
    assert.equal(last().status, 'failed'); assert.equal(deleted(), false);
    // All of it imported.
    await cbzAt(path.join(dir, 'Nova 001 (1976).cbz'));
    grab(); await mon.tick();
    assert.equal(last().status, 'imported'); assert.equal(last().error, null); assert.equal(deleted(), true);
  });
  await fs.rm(dir, { recursive: true, force: true }); await fs.rm(lib, { recursive: true, force: true });
});

test('one poll without the download does not end an old grab', async () => {
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11]);
  const dir = await tmp();
  await withSab(dir, async ({ state }) => {
    let clock = Date.now() + 3 * 3600_000;
    const id = ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 11, number: '1', title: 'Nova #1' });
    recordGrab(db, { issueId: id, source: 'usenet', client: 'sabnzbd', downloadId: 'n1', category: config.nzbCategory, title: 'Nova' });
    const mon = createDownloadMonitor({ db, now: () => clock });
    const active = () => db.prepare("SELECT COUNT(*) n FROM grabs WHERE status='active'").get().n;
    const slots = state.slots.map((s) => ({ ...s, status: 'Extracting' }));
    state.slots = []; await mon.tick(); assert.equal(active(), 1);
    state.slots = slots; clock += 600_000; await mon.tick(); assert.equal(active(), 1);
    state.slots = []; await mon.tick(); clock += 200_000; await mon.tick(); assert.equal(active(), 1);
    clock += 200_000; await mon.tick(); assert.equal(active(), 0, 'gone for good');
  });
  await fs.rm(dir, { recursive: true, force: true }); await fs.rm(lib, { recursive: true, force: true });
});

test('NZBGet cleanup sends whole-number ids, falls back to the queue and the old call, and reports a refusal', async () => {
  const cfg = { nzbClient: 'nzbget', nzbClientHost: 'h', nzbClientPort: 1 };
  const client = (answer) => {
    const calls = [];
    return { calls, c: makeNzbClient(cfg, { fetchImpl: async (_u, o) => { const { params } = JSON.parse(o.body); calls.push(params); return new Response(JSON.stringify(answer(params))); } }) };
  };
  let k = client(() => ({ result: true }));
  await k.c.remove('42'); assert.deepEqual(k.calls, [['HistoryFinalDelete', '', [42]]]);
  k = client((p) => ({ result: p[0] === 'GroupFinalDelete' }));
  await k.c.remove('42'); assert.equal(k.calls.at(-1)[0], 'GroupFinalDelete');
  k = client((p) => (p.length === 4 ? { result: true } : { error: { message: 'Invalid parameter' } }));
  await k.c.remove('42'); assert.deepEqual(k.calls.at(-1), ['HistoryFinalDelete', 0, '', [42]]);
  k = client(() => ({ result: false }));
  await assert.rejects(() => k.c.remove('42'), /did not remove/);
});

test('a file another program put there meanwhile is not replaced', async () => {
  const dir = await tmp(); const from = path.join(dir, 'new'), to = path.join(dir, 'a.cbz');
  await fs.writeFile(from, 'new'); await fs.writeFile(to, 'theirs');
  await assert.rejects(moveToFreeName(from, to), { code: 'EEXIST' });
  assert.equal(await fs.readFile(to, 'utf8'), 'theirs'); assert.ok(existsSync(from));
  await fs.rm(to); await moveToFreeName(from, to);
  assert.equal(await fs.readFile(to, 'utf8'), 'new'); assert.equal(existsSync(from), false);
  await fs.rm(dir, { recursive: true, force: true });
});

test('every tag of a wrapper counts, and none is thrown away in place', async () => {
  const dir = await tmp(); const p = path.join(dir, 'a.cbz');
  const tag = (n) => `<ComicInfo><Series>Nova</Series><Number>${n}</Number></ComicInfo>`;
  const bytes = await zipOf({ 'in.cbz': await zipOf({ '001.jpg': JPG }), 'ComicInfo.xml': tag(1), 'x/ComicInfo.xml': tag(7) });
  const { wrapperInfo } = await unwrapNestedBuffer(bytes);
  assert.deepEqual([wrapperInfo, ...wrapperInfo.also].map((i) => String(i.number)), ['1', '7']);
  await fs.writeFile(p, bytes);
  assert.equal((await unwrapNestedArchive(p)).unwrapped, false);
  assert.ok((await fs.readFile(p)).equals(bytes));
  await fs.rm(dir, { recursive: true, force: true });
});

test('a pack is kept when the issue list could not be updated', async () => {
  const { db, lib, add } = await nova();
  const sid = add(100, 2013, [11]);
  const dir = await tmp(); await cbzAt(path.join(dir, 'Nova 002 (2013).cbz'));
  const run = (scope, refreshVolume) => processPack(db, { dir, scope, dryRun: true, refreshVolume });
  const down = async () => { throw new Error('down'); };
  assert.equal((await run({ type: 'collection' }, down)).failed, 1);
  assert.equal((await run({ type: 'series', seriesId: sid }, down)).failed, 1);
  assert.equal((await run({ type: 'collection' }, async () => {})).unmatched, 1, 'an updated list without it is an answer');
  await fs.rm(dir, { recursive: true, force: true }); await fs.rm(lib, { recursive: true, force: true });
});

test('a download is on record as in doubt before its file is there', async () => {
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11]);
  const src = await tmp(); await cbzAt(path.join(src, 'x.cbz'));
  const folder = path.join(lib, '1976');
  const id = ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 11, number: '1', title: 'Nova #1' });
  const ic = { series: getSeriesById(db, sid), seriesTitle: 'Nova', seriesYear: '1976', seriesPath: folder, seriesType: 'comic' };
  // The app dies right after the file is placed: nothing from here on is saved.
  db.exec("CREATE TRIGGER stop BEFORE UPDATE OF status ON issues BEGIN SELECT RAISE(ABORT, 'stop'); END");
  await assert.rejects(finishImport(db, { issue: getIssueById(db, id), ic, fetched: { srcPath: path.join(src, 'x.cbz') }, source: 't' }), /stop/);
  const row = db.prepare('SELECT path, doubtful, mtime FROM library_files').get();
  assert.ok(existsSync(row.path)); assert.deepEqual([row.doubtful, row.mtime], [1, 0]);
  db.exec('DROP TRIGGER stop');
  setIssueStatus(db, id, 'downloading');
  await reconcileDownloading(db);
  assert.equal(getIssueById(db, id).status, 'done', 'and it is still known to be the new download');
  await fs.rm(src, { recursive: true, force: true }); await fs.rm(lib, { recursive: true, force: true });
});

test('a comic is not filed next to the metadata file of another', async () => {
  const src = await tmp(), dir = await tmp();
  await cbzAt(path.join(src, 'Issue.cbz'));
  const go = () => finalizeComic({ srcPath: path.join(src, 'Issue.cbz'), issue: { issue_number: '1', url: '' }, seriesTitle: 'S', seriesPath: dir });
  const first = (await go()).path;
  await fs.rename(first, first.replace(/cbz$/, 'cbr')); await fs.writeFile(first.replace(/cbz$/, 'xml'), '<ComicInfo/>');
  assert.notEqual((await go()).path, first);
  await fs.rm(src, { recursive: true, force: true }); await fs.rm(dir, { recursive: true, force: true });
});

test('conversion sees text cut in two and pictures from a style sheet', async () => {
  const d = await PDFDocument.create();
  const png = await d.embedPng(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  const page = d.addPage([10, 10]); page.drawImage(png); await d.flush();
  const add = (t) => page.node.addContentStream(d.context.register(d.context.stream(t)));
  add('BT (hi) T'); add('j ET');
  assert.match((await pdfToCbz(Buffer.from(await d.save({ useObjectStreams: false })))).reason, /text/);
  const epub = (css) => zipOf({ 'META-INF/container.xml': '<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>',
    'c.opf': '<package><manifest><item id="p" href="p.xhtml" media-type="application/xhtml+xml"/><item id="s" href="s.css" media-type="text/css"/></manifest><spine><itemref idref="p"/></spine></package>',
    'p.xhtml': '<html><head><link rel="stylesheet" href="s.css"/></head><body><img src="1.jpg"/></body></html>', '1.jpg': JPG, 's.css': css });
  assert.match((await epubToCbz(await epub('body { background-image: url(2.jpg) }'))).reason, /adds content/);
  const styled = async (html) => epubToCbz(await zipOf({ 'META-INF/container.xml': '<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>',
    'c.opf': '<package><manifest><item id="p" href="p.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="p"/></spine></package>', 'p.xhtml': html, '1.jpg': JPG }));
  for (const css of ['content: url("c.png")', 'content: "The end"']) assert.match((await styled(`<html><head><style>body::after { ${css} }</style></head><body><img src="1.jpg"/></body></html>`)).reason, /drawn content/);
  assert.equal((await styled('<html><head><style>body { margin: 0 }</style></head><body><img src="1.jpg"/></body></html>')).pages, 1);
  assert.equal((await epubToCbz(await epub('@font-face { src: url(a.ttf) } body { margin: 0 }'))).pages, 1);
});

test('a RAR that states more than an archive may unpack to is refused', async () => {
  const MB = 1 << 20;
  assert.throws(() => assertUnpacks([{ name: 'a.jpg', unpSize: 300 * MB }], MB), /too large to unpack/);
  assert.throws(() => assertUnpacks(Array(3).fill({ name: 'a.jpg', unpSize: 100 * MB }), MB), /too large to unpack/);
  assertUnpacks(Array(3).fill({ name: 'a.jpg', unpSize: 100 * MB }), 290 * MB);
  assert.equal((await rarInfo(toArrayBuffer(await fs.readFile('tests/fixtures/sample.cbr')))).ciXmls.length, 1);
});

test('a scan does not drop a download that landed while it listed the folder', async () => {
  const { db, lib, add } = await nova(); const sid = add(100, 1976, [11]);
  const row = (p) => upsertLibraryFile(db, { path: p, dir: lib, name: path.basename(p), size: 1, mtime: 1, valid: 1, series_id: sid });
  const old = await cbzAt(path.join(lib, 'old.cbz')); row(old);
  db.prepare("UPDATE library_files SET scanned_at='2020-01-01 00:00:00'").run();
  const since = librarySnapshot(db);
  const fresh = await cbzAt(path.join(lib, 'fresh.cbz')); row(fresh); row(path.join(lib, 'gone.cbz'));
  pruneLibraryFiles(db, new Set(), null, since);
  assert.deepEqual(db.prepare('SELECT path FROM library_files').all().map((r) => r.path), [fresh]);
  await fs.rm(lib, { recursive: true, force: true });
});

test('a download put under another name is recovered after a crash', async () => {
  const { db, lib, add } = await nova(); const sid = add(100, 1976, [11]);
  const id = ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 11, number: '1', title: 'Nova #1' });
  const p = await cbzAt(path.join(lib, 'Nova 001 (2).cbz'));
  upsertLibraryFile(db, { path: p, dir: lib, name: path.basename(p), size: 0, mtime: 0, valid: 0, series_id: sid, issue_id: id });
  db.prepare('UPDATE library_files SET doubtful=1').run();
  setIssueStatus(db, id, 'downloading');
  await reconcileDownloading(db);
  assert.deepEqual([getIssueById(db, id).status, getIssueById(db, id).file_path], ['done', p]);
  assert.deepEqual(db.prepare('SELECT valid, doubtful, page_count n FROM library_files').get(), { valid: 1, doubtful: 1, n: 1 });
  await fs.rm(lib, { recursive: true, force: true });
});

test('a pack is kept when a new series could not be looked up', async () => {
  const { db } = await nova(); const dir = await tmp();
  await cbzAt(path.join(dir, 'Brand New 001 (2026).cbz')); await cbzAt(path.join(dir, 'Brand New 002 (2026).cbz'));
  let asked = 0;
  const run = (search) => processPack(db, { dir, dryRun: true, scope: { type: 'collection', addNew: true }, cvClient: () => ({ search }) });
  assert.equal((await run(async () => { asked++; throw new Error('down'); })).failed, 2); assert.equal(asked, 1);
  assert.equal((await run(async () => [])).unmatched, 2);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a replaced comic hands its metadata file to the new one', async () => {
  const { db, lib, add } = await nova(); const sid = add(100, 1976, [11]);
  const old = await cbzAt(path.join(lib, 'Nova 001.cbz')), next = await cbzAt(path.join(lib, 'Nova 001 (2).cbz'));
  await fs.writeFile(path.join(lib, 'Nova 001.xml'), '<ComicInfo><Series>Nova</Series><Number>1</Number><Title>Mine</Title></ComicInfo>');
  const st = await fs.stat(old);
  upsertLibraryFile(db, { path: old, dir: lib, name: 'Nova 001.cbz', size: st.size, mtime: 1, valid: 1, series_id: sid });
  linkFileCvIssue(db, old, 11);
  await indexDownloadedFile(db, { path: next, seriesId: sid, cvId: 100, cvIssueId: 11 });
  assert.equal(existsSync(old), false);
  assert.match(await fs.readFile(path.join(lib, 'Nova 001 (2).xml'), 'utf8'), /Mine/);
  assert.deepEqual(db.prepare('SELECT has_metadata m, ci_title t FROM library_files').all(), [{ m: 1, t: 'Mine' }]);
  await fs.rm(lib, { recursive: true, force: true });
});

test('a temporary name fits wherever the real one does', () => {
  assert.ok(path.basename(tempNameFor(`/x/${'a'.repeat(250)}.cbz`)).length < 60);
});

test('a replaced comic with other metadata beside it keeps that as a spare', async () => {
  const { db, lib, add } = await nova(); const sid = add(100, 1976, [11]);
  const old = await cbzAt(path.join(lib, 'Nova 001.cbz')), next = await cbzAt(path.join(lib, 'Nova 001 (2).cbz'));
  await fs.writeFile(path.join(lib, 'Nova 001.xml'), '<ComicInfo><Title>Mine</Title></ComicInfo>');
  await fs.writeFile(path.join(lib, 'Nova 001 (2).xml'), '<ComicInfo><Series>Nova</Series><Number>1</Number></ComicInfo>');
  upsertLibraryFile(db, { path: old, dir: lib, name: 'Nova 001.cbz', size: 1, mtime: 1, valid: 1, series_id: sid });
  linkFileCvIssue(db, old, 11);
  await indexDownloadedFile(db, { path: next, seriesId: sid, cvId: 100, cvIssueId: 11 });
  assert.deepEqual((await fs.readdir(lib)).sort(), ['Nova 001 (2).cbz', 'Nova 001 (2).xml', 'Nova 001.xml.old']);
  // Again: the spare from before stays. A damaged copy cleaned up later leaves its own too.
  for (const [n, how] of [['.old2', async (p) => indexDownloadedFile(db, { path: next, seriesId: sid, cvId: 100, cvIssueId: 11 })], ['.old3', async (p) => { db.prepare('UPDATE library_files SET valid=0 WHERE path=?').run(p); await removeSupersededFiles(db, sid); }]]) {
    await cbzAt(old); await fs.writeFile(path.join(lib, 'Nova 001.xml'), `<ComicInfo><Title>${n}</Title></ComicInfo>`);
    upsertLibraryFile(db, { path: old, dir: lib, name: 'Nova 001.cbz', size: 1, mtime: 1, valid: 1, series_id: sid }); linkFileCvIssue(db, old, 11);
    await how(old);
    assert.equal(existsSync(old), false, n);
    assert.match(await fs.readFile(path.join(lib, `Nova 001.xml${n}`), 'utf8'), new RegExp(n));
  }
  await fs.rm(lib, { recursive: true, force: true });
});

test('moving to a free name never replaces a file, and an unpack limit is the release\'s fault', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'free-'));
  const [a, b, c] = ['a', 'b', 'c'].map((n) => path.join(dir, n));
  await fs.writeFile(a, 'a'); await fs.writeFile(b, 'b');
  await assert.rejects(moveToFreeName(a, b), { code: 'EEXIST' });
  await moveToFreeName(a, c);
  assert.deepEqual([(await fs.readdir(dir)).sort(), await fs.readFile(b, 'utf8'), await fs.readFile(c, 'utf8')], [['b', 'c'], 'b', 'a']);
  assert.ok(isCorruptContentError(new Error('a file inside the archive is too large to unpack: 001.jpg (over 256MB)')));
  await fs.rm(dir, { recursive: true, force: true });
});

test('a download that can not be placed leaves the record of the file at that name as it was', async (t) => {
  const { db, lib, add } = await nova();
  const sid = add(100, 1976, [11]);
  const src = await tmp(); await cbzAt(path.join(src, 'x.cbz'));
  const folder = path.join(lib, '1976');
  const id = ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 11, number: '1', title: 'Nova #1' });
  const issue = getIssueById(db, id);
  const ic = { series: getSeriesById(db, sid), seriesTitle: 'Nova', seriesYear: '1976', seriesPath: folder, seriesType: 'comic' };
  const p = targetPath('Nova', issue, 'cbz', '1976', folder, 'comic');
  upsertLibraryFile(db, { path: p, dir: folder, name: path.basename(p), size: 9, mtime: 9, valid: 1, ci_title: 'Kept', series_id: sid });
  const before = db.prepare('SELECT * FROM library_files').all();
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('no access'), { code: 'ENOENT' }); });
  await assert.rejects(finishImport(db, { issue, ic, fetched: { srcPath: path.join(src, 'x.cbz') }, source: 't' }), /no access/);
  assert.deepEqual(db.prepare('SELECT * FROM library_files').all(), before);
  await fs.rm(src, { recursive: true, force: true }); await fs.rm(lib, { recursive: true, force: true });
});

test('metadata is not handed to a name that another comic uses too', async () => {
  const { db, lib, add } = await nova(); const sid = add(100, 1976, [11]);
  const old = await cbzAt(path.join(lib, 'Nova 001.cbz')), next = await cbzAt(path.join(lib, 'Issue.cbz'));
  await fs.copyFile('tests/fixtures/sample.cbr', path.join(lib, 'Issue.cbr'));
  await fs.writeFile(path.join(lib, 'Nova 001.xml'), '<ComicInfo><Title>Mine</Title></ComicInfo>');
  upsertLibraryFile(db, { path: old, dir: lib, name: 'Nova 001.cbz', size: 1, mtime: 1, valid: 1, series_id: sid }); linkFileCvIssue(db, old, 11);
  await indexDownloadedFile(db, { path: next, seriesId: sid, cvId: 100, cvIssueId: 11 });
  assert.deepEqual((await fs.readdir(lib)).sort(), ['Issue.cbr', 'Issue.cbz', 'Nova 001.xml.old']);
  await fs.rm(lib, { recursive: true, force: true });
});

test('a RAR too large to check does not stand in the way of a good comic beside it', async (t) => {
  const dir = await tmp();
  await fs.copyFile('tests/fixtures/sample.cbr', path.join(dir, 'Big 001.cbr'));
  await cbzAt(path.join(dir, 'Big 001 alt.cbz'));
  const real = fs.stat;
  t.mock.method(fs, 'stat', async (p, ...o) => { const st = await real.call(fs, p, ...o); if (String(p).endsWith('.cbr')) st.size = 2 ** 40; return st; });
  assert.match((await importCompleted(dir, 'Big 001', { keepRar: true })).srcPath, /alt\.cbz$/);
  await fs.rm(path.join(dir, 'Big 001 alt.cbz'));
  assert.equal((await importCompleted(dir, 'Big 001', { keepRar: true })).format, 'cbr');
  await fs.rm(dir, { recursive: true, force: true });
});

test('pictures beside an EPUB that can not be converted are not taken for the comic', async () => {
  const dir = await tmp();
  await fs.writeFile(path.join(dir, 'Book.epub'), await new JSZip().file('mimetype', 'application/epub+zip').generateAsync({ type: 'nodebuffer' }));
  for (let i = 1; i <= 8; i++) await fs.writeFile(path.join(dir, `00${i}.jpg`), 'x');
  await assert.rejects(() => importCompleted(dir, 'Book'), /EPUB/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a RAR over the unpacking limit is not called damaged', async () => {
  const dir = await tmp(), p = path.join(dir, 'a.cbr');
  const rar = await fs.readFile('tests/fixtures/sample.cbr');
  // The first file's header (size byte at 27), its unpacked size rewritten to 400 MB.
  const vint = []; for (let n = 400 * 1048576; ; n = Math.floor(n / 128)) { if (n < 128) { vint.push(n); break; } vint.push((n % 128) | 128); }
  const body = Buffer.concat([rar.subarray(28, 34), Buffer.from(vint), rar.subarray(36, 28 + rar[27])]);
  const head = Buffer.concat([Buffer.from([body.length]), body]), crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(head) >>> 0);
  await fs.writeFile(p, Buffer.concat([rar.subarray(0, 23), crc, head, rar.subarray(28 + rar[27])]));
  const { ok, skipped } = await verifyArchive(p);
  assert.deepEqual([ok, skipped], [true, 'too large to verify']);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a metadata file is written beside a comic whose name is as long as names can be', async () => {
  const dir = await tmp(), p = await cbzAt(path.join(dir, `${'n'.repeat(250)}.cbz`)).catch(() => null);
  if (p) assert.match(await fs.readFile(await writeSidecar(p, '<ComicInfo/>'), 'utf8'), /ComicInfo/);
  assert.equal((await fs.readdir(dir)).filter((n) => n.endsWith('.part')).length, 0);
  await fs.rm(dir, { recursive: true, force: true });
});
