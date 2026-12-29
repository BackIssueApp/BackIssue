// A number inside a series' own title is not an issue number. Reading it as one
// links every volume to the same issue, and the "old copies" are then deleted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import config from '../src/config.js';
import * as D from '../src/db.js';
import { parseIssueFromFilename } from '../src/scanner.js';
import { buildIssueContext, finishImport } from '../src/downloader.js';
import { seriesDetail, statedNumber, copiesReplacedBy, supersededFiles } from '../src/copies.js';
import { linkFilesToCv } from '../src/cvmatch.js';
import { removeExtraCopies, removeSupersededFiles } from '../src/library.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
const cbz = async () => { const z = new JSZip(); z.file('001.png', PNG); return z.generateAsync({ type: 'nodebuffer' }); };

function setup(t, title, type = 'manga') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-title-'));
  const saved = { rootFolders: config.rootFolders, tagOnDownload: config.tagOnDownload };
  config.rootFolders = dir;
  t.after(() => { Object.assign(config, saved); fs.rmSync(dir, { recursive: true, force: true }); });
  const db = D.openDb(':memory:');
  const sid = D.upsertSeries(db, { title, url: 'cv:1' });
  D.setSeriesCv(db, sid, 1, { locked: 0 });
  D.setSeriesPath(db, sid, dir);
  db.prepare('UPDATE series SET type=? WHERE id=?').run(type, sid);
  D.upsertCvSeries(db, { id: 1, name: title, start_year: '2020', count_of_issues: 25 });
  for (let n = 1; n <= 25; n++) D.upsertCvIssue(db, { id: 100 + n, cv_series_id: 1, number: String(n) });
  const download = async (n) => {
    const id = D.ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 100 + n, number: String(n), title: `${title} #${n}` });
    const issue = D.getIssueById(db, id);
    await finishImport(db, { issue, ic: await buildIssueContext(db, issue, () => null), fetched: { buffer: await cbz() }, source: 'test' });
  };
  const add = async (name, extra = {}) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, await cbz());
    D.upsertLibraryFile(db, { path: p, dir, name, size: 1, mtime: 1, valid: 1, ...extra });
    D.linkLibraryFile(db, p, sid, null);
    if (extra.cv_issue_id) db.prepare('UPDATE library_files SET cv_issue_id=? WHERE path=?').run(extra.cv_issue_id, p);
    return p;
  };
  const files = () => fs.readdirSync(dir).filter((f) => /\.cb[zr]$/.test(f));
  const links = () => db.prepare('SELECT cv_issue_id c FROM library_files ORDER BY c').all().map((r) => r.c);
  return { db, sid, dir, download, add, files, links };
}

for (const tagging of ['off', 'on']) {
  for (const [title, type] of [['Kaiju No. 8', 'manga'], ['20th Century Boys', 'manga'], ['Mob Psycho 100', 'manga'], ['7 Seeds', 'manga'], ['86', 'manga'], ['Berserk', 'manga'], ['Kaiju No. 8', 'comic'], ['100 Bullets', 'comic'], ['52', 'comic']]) {
    test(`every download of "${title}" (${type}) is kept, tagging ${tagging}`, async (t) => {
      const s = setup(t, title, type);
      config.tagOnDownload = tagging;
      const wanted = [1, 2, 3, 7, 8, 20];
      for (const n of wanted) await s.download(n);
      assert.equal(s.files().length, wanted.length);
      linkFilesToCv(s.db, s.sid, 1);
      assert.deepEqual(s.links(), wanted.map((n) => 100 + n));
      await s.download(8); // a re-download still replaces its own copy only
      assert.equal(s.files().length, wanted.length);
    });
  }
}

test('the number is read after the series title', () => {
  const read = (name, title, manga = false) => parseIssueFromFilename(name, { titles: [title], manga });
  assert.equal(read('Kaiju No. 8 Vol. 03.cbz', 'Kaiju No. 8', true), '03');
  assert.equal(read('kaiju_no_8 v03 (2021) (Digital).cbz', 'Kaiju No. 8', true), '03');
  assert.equal(read('Kaijuu 8-gou v03 (2021).cbz', 'Kaiju No. 8', true), '03');
  assert.equal(read('Kaiju No. 8 V2020 #003.cbz', 'Kaiju No. 8'), '003');
  assert.equal(read('Spider-Man 2099 004 (1992).cbz', 'Spider-Man 2099 (1992)'), '004');
  assert.equal(read('Pokémon 5 012.cbz', 'Pokemon 5'), '012');
  assert.equal(read('Foo #1.cbz', 'Foo 1'), '1');
  assert.equal(read('Avengers 1.5.cbz', 'Avengers 1'), '1.5');
  assert.equal(read('20th Century Boys 05.cbz', '20'), '05');
  assert.equal(read('Kaiju No. 8.cbz', 'Kaiju No. 8'), null);
  assert.equal(read('Earth X #½.cbz', 'Earth X'), '½');
  assert.equal(read('[Group] Kaiju No. 8 #003.cbz', 'Kaiju No. 8'), '003');
  assert.equal(read('Monster No. 8 #003.cbz', 'Kaiju'), '003');
  assert.equal(read('52.cbz', '52'), '52');
  assert.equal(read('One Piece c003 v01.cbz', 'One Piece', true), '003');
  assert.equal(read('One Piece 003 Vol. 01.cbz', 'One Piece', true), '003');
  assert.equal(read('One Piece v01 c003.cbz', 'One Piece', true), parseIssueFromFilename('One Piece v01 c003.cbz'));
});

for (const name of ['Batman Annual 001.cbz', 'Batman Annual001.cbz', 'Batman Special 001.cbz', 'Batman TPB 01.cbz', 'Batman Giant-Size 001.cbz', 'Batman 005.cbz']) {
  test(`downloading #1 does not delete "${name}"`, async (t) => {
    const s = setup(t, 'Batman', 'comic');
    // Even when a wrong tag or an old link says it is issue 1.
    const p = await s.add(name, { ci_number: '1', cv_issue_id: 101 });
    await s.download(1);
    assert.ok(fs.existsSync(p));
    await removeExtraCopies(s.db, s.sid);
    assert.ok(fs.existsSync(p));
    s.db.prepare('UPDATE library_files SET valid=0 WHERE path=?').run(p);
    await removeSupersededFiles(s.db, s.sid);
    assert.ok(fs.existsSync(p));
  });
}

test('a file under an alternative name is read after that name', async (t) => {
  const s = setup(t, 'Kaiju', 'comic');
  D.setSeriesAliases(s.db, s.sid, 'Monster 8');
  await s.add('Monster 8 003.cbz');
  await s.add('Monster 8 (Digital).cbz');
  linkFilesToCv(s.db, s.sid, 1);
  assert.deepEqual(s.links(), [null, 103]);
});

test('only a name that is plainly "series, number" says which issue a file is', () => {
  const says = (name, title = 'Batman', manga = false) => statedNumber(name, { titles: [title], manga });
  for (const name of ['Batman V2016 #001.cbz', 'Batman 001 (2016) (Digital) (Group-DCP).cbz', 'Batman.001.2016.Digital.cbz', 'Batman (2016) 001.cbr',
    'Batman #001 (of 06).cbz', 'batman_001_(2016).cbz', 'Batman Vol. 3 #001.cbz', 'Batman #001 (c2c) (2048px).cbz',
    'Batman Issue 001.cbz', '[DCP] Batman #1.cbz', 'Batman-001.cbz', 'Batman #001 (2016-2018).cbz', 'Batman #001 (2016-05-01).cbz']) assert.equal(says(name), '1', name);
  for (const name of ['Batman and Robin #001.cbz', 'The Batman Who Laughs #001.cbz', 'Superman #001.cbz', 'Batman Beyond 001.cbz', 'Batman #001-006.cbz',
    'Batman 001 & 002.cbz', 'Batman #001 and #002.cbz', 'Batman #001 (Issues #001-006).cbz', 'Batman #001 (001-006).cbz', 'Batman Vol. 1.cbz',
    'Batman Vol. 01-03.cbz', 'Batman (001-006) 001.cbz', 'Batman #001 (Collects 001 through 006).cbz', 'Batman .5.cbz', 'Batman.5.cbz',
    'Batman - 001 - The Court.cbz', 'Batman_#001_-_006.cbz', 'Batman #001 (Part 1 of 2).cbz', 'Batman 2099 001 (1992).cbz',
    'Batman (The Long Halloween) 001.cbz', 'Batman 001 (The Long Halloween).cbz', 'Batman 001 (1 of 2).cbz', 'Batman 001 (Halloween).cbz',
    '[FCBD] Batman 001.cbz', 'Batman 001 (2020) (FCBD).cbz', 'Batman (2016) (Beyond) 001.cbz', 'Batman 001 (2016) (Part1).cbz',
    'Batman -1.cbz', 'Batman.cbz', 'ENG - Batman 001.cbz']) assert.equal(says(name), null, name);
  assert.equal(says('Batman #-1.cbz'), '-1');
  assert.equal(says('Batman #016.HU.cbz'), '16.hu');
  assert.equal(says('Batman #½.cbz'), '0.5');
  assert.equal(says('Kaiju No. 8 Vol. 03.cbz', 'Kaiju No. 8', true), '3');
  assert.equal(says('Kaiju No. 8 v03 (2021) (Digital) (1r0n).cbz', 'Kaiju No. 8', true), '3');
  assert.equal(says('Kaiju.No.8.003.2021.cbz', 'Kaiju No. 8'), '3');
  assert.equal(says('ENG - Kaiju No. 8 003.cbz', 'Kaiju No. 8', true), null);
  assert.equal(says('Kaiju No. 8 Vol. 01-03.cbz', 'Kaiju No. 8', true), null);
  assert.equal(says('One Piece Vol. 01 (3-in-1 Edition).cbz', 'One Piece', true), null);
  assert.equal(says('One Piece 001 - Romance Dawn.cbz', 'One Piece', true), null);
  assert.equal(says('One Piece #001.cbz', 'One Piece', true), null);
  assert.equal(says('One Piece V2003 #001.cbz', 'One Piece', true), '1');
  assert.equal(says('One Piece v01 (Chapter 002).cbz', 'One Piece', true), null);
  assert.equal(says('The Books of Magic 001 (Part 1 of 2).cbz', 'The Books of Magic'), null);
  assert.equal(says('One Piece 001.cbz', 'One Piece', true), null);
  assert.equal(says('One Piece v01 c003.cbz', 'One Piece', true), null);
});

test('a download whose name and tag disagree replaces nothing', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  const old = await s.add('Batman #001.cbz', { cv_issue_id: 101 });
  const fresh = await s.add('Batman #005.cbz', { ci_number: '1', cv_issue_id: 101 });
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid), []);
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid, { known: true }).map((f) => f.path), [old]);
});

test('a re-download under a pattern of your own still replaces its copy', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  const saved = config.filePattern;
  t.after(() => { config.filePattern = saved; });
  config.filePattern = '{issue} by hand - {series}';
  await s.download(1); await s.download(2); await s.download(1);
  assert.equal(s.files().length, 2);
});

for (const name of ['Batman #001-006.cbz', 'Batman 001 & 002.cbz', 'Superman #001.cbz', 'Batman Holiday Special 001.cbz', 'Batman c 001.cbz', 'Batman and Robin #001.cbz', 'Batman Collection Vol. 01.cbz', 'Batman One.Shot 001.cbz', 'Batman TPB01.cbz', 'Batman Chapter001.cbz', 'Batman #-1.cbz']) {
  test(`"${name}" is not a copy of Batman #1`, async (t) => {
    const s = setup(t, 'Batman', 'comic');
    D.setSeriesAliases(s.db, s.sid, 'Batman Annual');
    const p = await s.add(name, { cv_issue_id: 101 });
    const annual = await s.add('Batman Annual 001.cbz', { cv_issue_id: 101 });
    await s.download(1);
    await removeExtraCopies(s.db, s.sid);
    assert.ok(fs.existsSync(p) && fs.existsSync(annual));
    const d = await seriesDetail(s.db, s.sid);
    assert.equal(d.duplicates, 0);
  });
}

test('a tag that disagrees with the name keeps the file', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  const p = await s.add('Batman 001.cbz', { ci_number: '5 (of 6)', cv_issue_id: 101 });
  await s.download(1);
  assert.ok(fs.existsSync(p));
});

test('an issue marker beats the number of a story part', () => {
  assert.equal(parseIssueFromFilename('Batman Issue 002 - Part #1.cbz', { titles: ['Batman'] }), '002');
  assert.equal(parseIssueFromFilename('Batman No. 002 - Part #1.cbz', { titles: ['Batman'] }), '002');
  assert.equal(parseIssueFromFilename('Batman 002 (2016) - Part #1.cbz', { titles: ['Batman'] }), '002');
  assert.equal(parseIssueFromFilename('DC - Batman No. 002 - Part #1.cbz', { titles: ['Batman'] }), '002');
  assert.equal(parseIssueFromFilename('Batman 002 - Part #1 of 6.cbz', { titles: ['Batman'] }), '002');
  assert.equal(parseIssueFromFilename('Batman Part #1.cbz', { titles: ['Batman'] }), '1');
  assert.equal(parseIssueFromFilename('Avengers 1.25.cbz', { titles: ['Avengers 1'] }), '1.25');
  assert.equal(parseIssueFromFilename('Avengers 1.05.cbz', { titles: ['Avengers 1'] }), '1.05');
  assert.equal(parseIssueFromFilename('Mob.Psycho.100.03.cbz', { titles: ['Mob Psycho 100'] }), '03');
  assert.equal(parseIssueFromFilename('Batman (#½).cbz', { titles: ['Batman'] }), '½');
  for (const name of ['Batman (#003).cbz', 'Batman [#003].cbz']) assert.equal(parseIssueFromFilename(name, { titles: ['Batman'] }), '003');
  assert.equal(parseIssueFromFilename('Batman 002 - Part #1.cbz', { titles: ['Batman'] }), '002');
  assert.equal(parseIssueFromFilename('Batman (2016) 002 - Part #1.cbz', { titles: ['Batman'] }), '002');
  assert.equal(parseIssueFromFilename('One Piece c018-026.cbz', { titles: ['One Piece'], manga: true }), null);
  assert.equal(parseIssueFromFilename('Batman Vol. 3 (2016) #001.cbz', { titles: ['Batman'] }), '001');
  assert.equal(parseIssueFromFilename('One Piece v03 c2c.cbz', { titles: ['One Piece'], manga: true }), '03');
  assert.equal(parseIssueFromFilename('Kaiju No. 8 #003.cbz'), '003');
});

test('a series named by a number keeps its issue with tags behind it', () => {
  for (const name of ['52.cbz', '52 (Digital).cbz', '52 (2020).cbz']) assert.equal(parseIssueFromFilename(name, { titles: ['52'] }), '52', name);
});

test('the first issues of two dated runs are not copies, assigned by hand or not', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  const old = await s.add('Batman V2016 #001.cbz', { cv_issue_id: 101 });
  const fresh = await s.add('Batman V2020 #001.cbz', { cv_issue_id: 101 });
  const replaced = () => copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid, { known: true }).map((f) => f.path);
  assert.deepEqual(replaced(), []);
  assert.equal((await seriesDetail(s.db, s.sid)).duplicates, 0);
  D.setFileIssueOverride(s.db, old, 101);
  assert.deepEqual(replaced(), []);
  const plain = await s.add('Batman 001 (2016).cbz', { cv_issue_id: 101 });
  assert.deepEqual(replaced(), [plain]);
  const unnamed = await s.add('Batman #001.cbz', { cv_issue_id: 101 });
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, unnamed), s.sid, { known: true }), []);
});

test('a volume number in the name beats a stale tag, whatever chapters it lists', async (t) => {
  const s = setup(t, 'One Piece');
  await s.add('One Piece v03 (c018-026).cbz', { ci_volume: '1' });
  linkFilesToCv(s.db, s.sid, 1);
  assert.deepEqual(s.links(), [103]);
  const bare = await s.add('Vol. 03.cbz', { ci_volume: '1' });
  linkFilesToCv(s.db, s.sid, 1);
  assert.equal(D.getLibraryFile(s.db, bare).cv_issue_id, 103);
});

test('a differing run in the tag counts even when the names agree', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  await s.add('Batman V2020 #001.cbz', { ci_volume: '2016', cv_issue_id: 101 });
  const fresh = await s.add('Batman V2020 #001 (2).cbz', { ci_volume: '2020', cv_issue_id: 101 });
  await s.add('Batman V2020 #001.cbr', { ci_volume: '2011', cv_issue_id: 101, valid: 0 });
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid, { known: true }), []);
  assert.equal((await seriesDetail(s.db, s.sid)).duplicates, 0);
  assert.equal(supersededFiles(s.db, s.sid).length, 0);
  s.db.prepare('UPDATE library_files SET ci_volume=NULL WHERE path=?').run(fresh);
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid, { known: true }), []);
});

test('a download tagged as another issue than the copy on disk replaces nothing', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  await s.add('Batman V2020 #001.cbz', { ci_number: '1', cv_issue_id: 101 });
  const fresh = await s.add('Batman V2020 #001 (101).cbz', { ci_number: '5', cv_issue_id: 101 });
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid, { known: true }), []);
});

test('a download tagged as another volume than asked for leaves an untagged original alone', async (t) => {
  const s = setup(t, 'Kaiju No. 8');
  await s.add('Kaiju No. 8 v03.cbz', { cv_issue_id: 103 });
  const fresh = await s.add('Kaiju No. 8 Vol. 03.cbz', { ci_number: '5', cv_issue_id: 103 });
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid, { known: true }), []);
});

test('files assigned by hand but tagged as different issues are not duplicates', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  for (const [name, n, valid] of [['a.cbz', '1', 1], ['b.cbz', '5', 1], ['c.cbz', '6', 0]]) {
    D.setFileIssueOverride(s.db, await s.add(name, { ci_number: n, cv_issue_id: 101, valid }), 101);
  }
  assert.equal((await seriesDetail(s.db, s.sid)).duplicates, 0);
  assert.equal(supersededFiles(s.db, s.sid).length, 0);
});

test('a wrong tag on either side of a known download keeps the copy on disk', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  const old = await s.add('Batman V2020 #001.cbz', { cv_issue_id: 101 });
  const fresh = await s.add('Batman V2020 #001 (101).cbz', { ci_series: 'Superman', ci_number: '1', cv_issue_id: 101 });
  const replaced = () => copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid, { known: true }).map((f) => f.path);
  assert.deepEqual(replaced(), []);
  s.db.prepare('UPDATE library_files SET ci_series=NULL, ci_number=NULL WHERE path=?').run(fresh);
  assert.deepEqual(replaced(), [old]);
  D.setFileIssueOverride(s.db, old, 101);
  s.db.prepare("UPDATE library_files SET ci_number='5' WHERE path=?").run(old);
  assert.deepEqual(replaced(), []);
  s.db.prepare("UPDATE library_files SET ci_number='1', ci_series='Superman' WHERE path=?").run(old);
  assert.deepEqual(replaced(), []);
});

test('a download linked to another issue than the one fetched replaces nothing', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  const old = await s.add('Batman #005.cbz', { cv_issue_id: 105 });
  const fresh = await s.add('Batman 005.cbz', { ci_number: '5', cv_issue_id: 105 });
  const replaced = () => copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid).map((f) => f.path);
  assert.deepEqual(replaced(), [old]);
  const id = D.upsertIssue(s.db, { seriesId: s.sid, title: 'Batman #1', issueNumber: '1', url: 'x:9' });
  s.db.prepare('UPDATE library_files SET issue_id=? WHERE path=?').run(id, fresh);
  assert.deepEqual(replaced(), []);
});

test('a regular issue is not a copy in a series of annuals', async (t) => {
  const s = setup(t, 'Batman Annual', 'comic');
  D.setSeriesAliases(s.db, s.sid, 'Batman');
  await s.add('Batman 001.cbz', { ci_series: 'Batman Annual' });
  const old = await s.add('Batman Annual #001.cbz');
  const fresh = await s.add('Batman Annual 001.cbz');
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid, { known: true }).map((f) => f.path), [old]);
});

test('tags naming different runs keep both files', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  await s.add('Batman 001.cbz', { ci_volume: '2016', cv_issue_id: 101 });
  const fresh = await s.add('Batman #001.cbz', { ci_volume: '2020', cv_issue_id: 101 });
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid, { known: true }), []);
  assert.equal((await seriesDetail(s.db, s.sid)).duplicates, 0);
});

test('the first issues of two numbered runs are not copies', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  await s.add('Batman Vol. 2 #001.cbz', { cv_issue_id: 101 });
  const fresh = await s.add('Batman Vol. 3 #001.cbz', { cv_issue_id: 101 });
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid, { known: true }), []);
  assert.equal((await seriesDetail(s.db, s.sid)).duplicates, 0);
});

test('a tag naming another series keeps the file, even under the same name', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  const a = await s.add('Batman V2020 #001.cbr', { ci_series: 'Batman Annual', ci_number: '1', cv_issue_id: 101 });
  const b = await s.add('Batman 001.cbz', { ci_series: 'Batman (Annual)', ci_number: '1', cv_issue_id: 101 });
  await s.download(1);
  assert.ok(fs.existsSync(a) && fs.existsSync(b));
});

test('an annual named like a regular issue does not replace it', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  D.setSeriesAliases(s.db, s.sid, 'Batman Annual');
  const old = await s.add('Batman #001.cbz');
  const fresh = await s.add('Batman #001 (2).cbz');
  const id = D.upsertIssue(s.db, { seriesId: s.sid, title: 'Batman Annual 1', issueNumber: '1', url: 'x:annual-1' });
  s.db.prepare('UPDATE library_files SET issue_id=? WHERE path=?').run(id, fresh);
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid), []);
  s.db.prepare('UPDATE library_files SET cv_issue_id=101').run(); // both linked by number alone
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid), []);
  s.db.prepare('UPDATE library_files SET issue_id=NULL WHERE path=?').run(fresh);
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid).map((f) => f.path), [old]);
  s.db.prepare("UPDATE library_files SET ci_series='Batman Annual' WHERE path=?").run(old);
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, fresh), s.sid), []);
});

test('without a matched volume, a re-download under any pattern replaces its own issue only', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  s.db.prepare('UPDATE series SET cv_id=NULL WHERE id=?').run(s.sid);
  const id = D.upsertIssue(s.db, { seriesId: s.sid, title: 'Batman #1', issueNumber: '1', url: 'x:1' });
  const other = D.upsertIssue(s.db, { seriesId: s.sid, title: 'Batman Annual 1', issueNumber: '1', url: 'x:2' });
  const files = [await s.add('001 by hand - Batman.cbz'), await s.add('001 by hand - Batman (77).cbz')];
  const link = (p, i) => s.db.prepare('UPDATE library_files SET issue_id=? WHERE path=?').run(i, p);
  link(files[0], id); link(files[1], id);
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, files[1]), s.sid).map((f) => f.path), [files[0]]);
  const tag = (p, n) => s.db.prepare('UPDATE library_files SET ci_number=? WHERE path=?').run(n, p);
  tag(files[0], '5'); tag(files[1], '1');
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, files[1]), s.sid), []);
  tag(files[0], null); tag(files[1], '5');
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, files[1]), s.sid), []);
  tag(files[1], '1');
  link(files[1], other);
  assert.deepEqual(copiesReplacedBy(s.db, D.getLibraryFile(s.db, files[1]), s.sid), []);
  const third = D.upsertIssue(s.db, { seriesId: s.sid, title: 'Batman #1 (1990)', issueNumber: '1', url: 'x:3' });
  const plain = [await s.add('Batman 001.cbz'), await s.add('Batman #001.cbz')];
  link(plain[0], id); link(plain[1], third);
  assert.ok(!copiesReplacedBy(s.db, D.getLibraryFile(s.db, plain[1]), s.sid).some((f) => f.path === plain[0]));
});

test('a chapter is not linked to the volume it came from', async (t) => {
  const s = setup(t, 'One Piece');
  const names = ['One Piece 030 Vol. 01.cbz', '030 Vol. 01.cbz', '030 - Vol. 01.cbz', '030.cbz', '030 (Digital).cbz', '030 Vol. 01 (2020).cbz', 'One Piece v01 (Chapter 030).cbz', 'One Piece v01 c030.cbz'];
  for (const name of names) await s.add(name, { ci_volume: '1' });
  linkFilesToCv(s.db, s.sid, 1);
  assert.deepEqual(s.links(), names.map(() => null));
  for (const name of ['One Piece v01 (c001-007) (c2c).cbz', 'One Piece v01 (c001-c007).cbz', 'One Piece v01 (Ch. 1 - Ch. 7).cbz', 'One Piece v01 c001-c007.cbz', 'One Piece v01 (c001—c007).cbz', 'One Piece v01 (Ch. 1 to 7).cbz', 'One Piece c001—c007.cbz', 'One Piece (c001-007) (c2c).cbz', 'One Piece (Ch. 1 to 7).cbz']) {
    const whole = await s.add(name, { ci_volume: '1' });
    linkFilesToCv(s.db, s.sid, 1);
    assert.equal(D.getLibraryFile(s.db, whole).cv_issue_id, 101, name);
  }
});

test('a wrongly linked good file does not push out the real, broken one', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  await s.add('Batman 005.cbz', { ci_number: '1', cv_issue_id: 101 });
  const real = await s.add('Batman 001.cbr', { valid: 0, cv_issue_id: 101 });
  assert.equal(await removeSupersededFiles(s.db, s.sid), 0);
  assert.ok(fs.existsSync(real));
});

test('a copy that is gone from disk is not the one kept', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  const gone = await s.add('Batman 001.cbz', { cv_issue_id: 101, has_metadata: 1 });
  const only = await s.add('Batman #001 (2020).cbz', { cv_issue_id: 101 });
  fs.rmSync(gone);
  assert.equal((await removeExtraCopies(s.db, s.sid)).removed, 0);
  assert.ok(fs.existsSync(only));
});

test('an issue with a suffix is still replaced', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  D.upsertCvIssue(s.db, { id: 199, cv_series_id: 1, number: '16.HU' });
  await s.add('Batman #016.HU.cbz', { ci_number: '16.HU', cv_issue_id: 199, has_metadata: 1 });
  await s.add('Batman #016.HU (copy).cbz', { ci_number: '16.HU', cv_issue_id: 199 });
  assert.equal((await removeExtraCopies(s.db, s.sid)).removed, 1);
});

test('a chapter file is not a copy of the volume with its number', async (t) => {
  const s = setup(t, 'One Piece');
  const p = await s.add('One Piece Chapter 001.cbz');
  await s.download(1);
  assert.ok(fs.existsSync(p));
});

test('real copies are still replaced and cleaned up', async (t) => {
  const s = setup(t, 'Batman Annual', 'comic');
  const old = await s.add('Batman Annual 001 (2020) (old).cbr');
  await s.download(1);
  assert.ok(!fs.existsSync(old));
  await s.add('Batman Annual 001 (copy).cbz', { cv_issue_id: 101 });
  assert.equal((await removeExtraCopies(s.db, s.sid)).removed, 1);
  assert.equal(s.files().length, 1);
});

test('a hand assignment to another issue is no reason to delete', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  const p = await s.add('Batman 077.cbz', { cv_issue_id: 101 });
  s.db.prepare('INSERT INTO file_issue_overrides (path, cv_issue_id) VALUES (?, ?)').run(p, 9999);
  await s.download(1);
  assert.ok(fs.existsSync(p));
});

test('a file assigned by hand is replaced whatever its name says', async (t) => {
  const s = setup(t, 'Batman', 'comic');
  const p = await s.add('Batman 077.cbz', { cv_issue_id: 101 });
  s.db.prepare('INSERT INTO file_issue_overrides (path, cv_issue_id) VALUES (?, ?)').run(p, 101);
  await s.download(1);
  assert.ok(!fs.existsSync(p));
});
