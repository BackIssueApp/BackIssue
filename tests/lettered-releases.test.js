// Releases of lettered issues ("065.DEATHS", "016.HU", "027AU"): found for their
// own issue, never taken for the plain number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import * as D from '../src/db.js';
import { parseReleaseName, scoreRelease, autoTarget, autoQueries } from '../src/sources/usenet.js';
import { initRssTables, buildWantedIndex, matchFeedItems } from '../src/rsswatch.js';
import { processPack } from '../src/pack.js';

const NAME = 'The Amazing Spider-Man';
function seed(numbers = ['5', '16', '16.HU', '27AU', '44', '65', '65.DEATHS']) {
  const db = D.openDb(':memory:');
  initRssTables(db);
  const sid = D.upsertSeries(db, { title: NAME, url: 'cv:1' });
  D.upsertCvSeries(db, { id: 1, name: NAME, start_year: '2022', count_of_issues: numbers.length });
  D.setSeriesCv(db, sid, 1, { locked: 0 });
  D.setFollowed(db, sid, 1);
  numbers.forEach((number, i) => D.upsertCvIssue(db, { id: 100 + i, cv_series_id: 1, number }));
  return { db, sid, ctx: (number) => ({ db, series: D.getSeriesById(db, sid), seriesTitle: NAME, seriesNames: [NAME], issue: { issue_number: number } }) };
}

test('a lettered release scores for its own issue only', () => {
  const { ctx } = seed();
  const fits = (title, number) => scoreRelease(title, autoTarget(ctx(number), [NAME])) != null;
  for (const [title, own, plain] of [
    ['The Amazing Spider-Man 065.DEATHS (2024) (Digital) (Group)', '65.DEATHS', '65'],
    ['The.Amazing.Spider-Man.065.DEATHS.2024.digital-Group', '65.DEATHS', '65'],
    ['The Amazing Spider-Man #65.Deaths (2024)', '65.DEATHS', '65'],
    ['The Amazing Spider-Man 016.HU (2013) (Digital)', '16.HU', '16'],
    ['Amazing Spider-Man 027AU (2013)', '27AU', '27'],
  ]) {
    assert.ok(fits(title, own), `${title} is ${own}`);
    assert.ok(!fits(title, plain), `${title} is not ${plain}`);
  }
  assert.ok(!fits('The Amazing Spider-Man 065 (2024)', '65.DEATHS'));
  // Words behind a number that are no issue of the series change nothing.
  assert.ok(fits('The Amazing Spider-Man 065 (2024)', '65'));
  assert.ok(fits('The.Amazing.Spider-Man.065.digital.Group', '65'));
  assert.ok(fits('The Amazing Spider-Man 005a (2022)', '5'));
  // A target without a catalogue still finds what it asks for.
  assert.ok(scoreRelease('The Amazing Spider-Man 065.DEATHS (2024)', { series: NAME, number: '65.DEATHS' }) != null);
});

test('the release parser keeps the series and the year', () => {
  const p = parseReleaseName('The.Amazing.Spider-Man.065.DEATHS.2024.digital-Group', new Set(['65.deaths']));
  assert.deepEqual([p.series, p.number, p.year], [NAME, '65.deaths', '2024']);
});

test('searches ask for the lettered number, then for the name', () => {
  const { ctx } = seed();
  assert.deepEqual(autoQueries('Foo', ctx('65.DEATHS')), ['Foo 065 DEATHS', 'Foo']);
  assert.deepEqual(autoQueries('Foo', ctx('27AU')), ['Foo 027AU', 'Foo']);
  assert.deepEqual(autoQueries('Foo', ctx('65')), ['Foo 065']);
});

test('feeds give a lettered release to its own issue', () => {
  const { db } = seed();
  const other = D.upsertSeries(db, { title: 'Foo', url: 'cv:2' });
  D.upsertCvSeries(db, { id: 2, name: 'Foo', start_year: '2022', count_of_issues: 1 });
  D.setSeriesCv(db, other, 2, { locked: 0 });
  D.setFollowed(db, other, 1);
  D.upsertCvIssue(db, { id: 200, cv_series_id: 2, number: '27' });
  const got = matchFeedItems([
    { guid: 'a', title: 'The Amazing Spider-Man 065.DEATHS (2022) (Digital)', size: 40e6 },
    { guid: 'b', title: 'Foo 027AU (2022)', size: 40e6 }, // another series has a 27AU, this one does not
  ], buildWantedIndex(db));
  assert.deepEqual(got.map((m) => `${m.wanted.series_title} ${m.wanted.issue_number}`), [`${NAME} 65.DEATHS`, 'Foo 27']);
});

test('feeds: the run whose year fits best gets the release', () => {
  const { db } = seed(['5A']);
  const sid = D.upsertSeries(db, { title: NAME, url: 'cv:4' });
  D.upsertCvSeries(db, { id: 4, name: NAME, start_year: '2030', count_of_issues: 1 });
  D.setSeriesCv(db, sid, 4, { locked: 0 });
  D.setFollowed(db, sid, 1);
  D.upsertCvIssue(db, { id: 401, cv_series_id: 4, number: '5' });
  db.prepare("UPDATE series SET year='2030' WHERE id=?").run(sid);
  db.prepare("UPDATE series SET year='2022' WHERE id<>?").run(sid);
  const twice = ['a', 'b'].map((guid) => ({ guid, title: 'The Amazing Spider-Man 005A (2030)', size: 40e6 }));
  const got = matchFeedItems(twice, buildWantedIndex(db)); // the second copy is not for the other run
  assert.deepEqual(matchFeedItems([{ guid: 'c', title: 'The Amazing Spider-Man 005A (Digital)', size: 40e6 }], buildWantedIndex(db)), []);
  assert.deepEqual(got.map((m) => m.wanted.issue_number), ['5']);
});

test('packs import a lettered file as its own issue, also when the issue list had to be updated', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bi-lettered-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const z = new JSZip(); z.file('001.png', 'x');
  await fs.writeFile(path.join(dir, 'The Amazing Spider-Man 065.DEATHS (2022) (Digital).cbz'), await z.generateAsync({ type: 'nodebuffer' }));
  for (const type of ['collection', 'series']) {
    const { db, sid } = seed();
    const r = await processPack(db, { dir, scope: { type, seriesId: sid }, dryRun: true });
    assert.deepEqual(r.details.map((d) => d.reason), [`${NAME} #65.DEATHS`]);
    const late = seed(['64']);
    const refreshVolume = async () => { D.upsertCvIssue(late.db, { id: 300, cv_series_id: 1, number: '65.DEATHS' }); };
    const r2 = await processPack(late.db, { dir, scope: { type, seriesId: late.sid }, dryRun: true, refreshVolume });
    assert.deepEqual(r2.details.map((d) => d.reason), [`${NAME} #65.DEATHS`]);
  }
});

test('packs: a story part is not the issue, and each run of a name is read by its own list', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bi-lettered-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const z = new JSZip(); z.file('001.png', 'x');
  const file = async (name) => fs.writeFile(path.join(dir, name), await z.generateAsync({ type: 'nodebuffer' }));
  const { db, sid } = seed(['5', '5A']);
  await file('The Amazing Spider-Man #005 - Part 5A (2022).cbz');
  const one = await processPack(db, { dir, scope: { type: 'series', seriesId: sid }, dryRun: true });
  assert.deepEqual(one.details.map((d) => d.reason), [`${NAME} #5`]);
  // An older run has a 5A; in the new one "005A" is a cover of #5.
  await fs.rm(path.join(dir, 'The Amazing Spider-Man #005 - Part 5A (2022).cbz'));
  const sid2 = D.upsertSeries(db, { title: NAME, url: 'cv:3' });
  D.upsertCvSeries(db, { id: 3, name: NAME, start_year: '2030', count_of_issues: 1 });
  D.setSeriesCv(db, sid2, 3, { locked: 0 });
  D.setFollowed(db, sid2, 1);
  D.upsertCvIssue(db, { id: 400, cv_series_id: 3, number: '5', cover_date: '2030-01-01' });
  db.prepare("UPDATE cv_issues SET cover_date='2022-05-01' WHERE cv_series_id=1").run();
  await file('The Amazing Spider-Man 005A (2030).cbz');
  const two = await processPack(db, { dir, scope: { type: 'collection' }, dryRun: true });
  assert.deepEqual(two.details.map((d) => [d.outcome, d.reason]), [['would-import', `${NAME} #5`]]);
});
