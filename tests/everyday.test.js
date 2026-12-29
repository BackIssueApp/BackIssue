// Small things that went wrong quietly: automatic searches that never reached
// some issues, dates and searches that missed what was there, numbers that
// stopped too early.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  openDb, upsertSeries, setSeriesCv, setFollowed, setMonitor, upsertCvSeries, upsertCvIssue, upsertLibraryFile,
  ensureCvIssueRow, setIssueStatus, listWantedIssues, queueWanted, linkFileCvIssue, policyWants, withIssueDates, collectionSeries, collectionPage, SERIES_TYPES,
} from '../src/db.js';
import { nextCronTime } from '../src/cron.js';
import { createScheduler } from '../src/scheduler.js';
import { validateSettings } from '../src/settings.js';
import { fillSearchIndex, updateSearchIndex } from '../src/searchIndex.js';
import { collectionStats, metadataInUse } from '../src/stats.js';
import { initCountWorker, workerCall } from '../src/countWorker.js';
import { execFileSync } from 'node:child_process';
import { seriesDetail } from '../src/copies.js';
import { createApp } from '../src/server.js';

function seed(file = ':memory:', issues = 6) {
  const db = openDb(file);
  const id = upsertSeries(db, { title: 'Saga (2012)', url: 'cv:1', publisher: 'Image' });
  setSeriesCv(db, id, 1, { locked: 0 }); setFollowed(db, id, 1);
  upsertCvSeries(db, { id: 1, name: 'Saga', publisher: 'Image', start_year: '2012', count_of_issues: issues });
  for (let n = 1; n <= issues; n++) upsertCvIssue(db, { id: n, cv_series_id: 1, number: String(n), name: `n${n}`, cover_date: '2012-05-01' });
  return { db, id };
}
const queued = (db, id, n, status) => setIssueStatus(db, ensureCvIssueRow(db, { seriesId: id, cvIssueId: n, number: String(n), title: `Saga #${n}` }), status);

test('issues that failed or are queued do not use up an automatic search', () => {
  const { db, id } = seed();
  for (const n of [1, 2, 3]) queued(db, id, n, 'failed');
  queued(db, id, 4, 'queued');
  const got = (lane, limit) => listWantedIssues(db, { lane, limit }).items.map((i) => i.cv_issue_id);
  assert.deepEqual(got('new', 2), [5, 6]);
  assert.equal(listWantedIssues(db, { lane: 'new' }).total, 2);
  const retry = got('retry', 10);
  assert.deepEqual(retry.slice(0, 2).sort(), [5, 6], 'those never tried come first');
  assert.deepEqual(retry.slice(2).sort(), [1, 2, 3]);
});

test('"new issues only" does not take a special without a number for a new issue', () => {
  const { db, id } = seed();
  upsertCvIssue(db, { id: 90, cv_series_id: 1, number: 'Annual', name: 'a' });
  setMonitor(db, id, 'new');
  db.prepare("UPDATE series SET monitor_from='0' WHERE id=?").run(id);
  assert.equal(policyWants(db, id, 90), false);
  assert.equal(policyWants(db, id, 6), true);
});

test('a release date is found however the number is written', () => {
  const { db } = seed();
  assert.equal(withIssueDates(db, { issue_number: '001' }, 1).cover_date, '2012-05-01');
  assert.equal(withIssueDates(db, { issue_number: '77' }, 1).cover_date, undefined);
});

test('29 February is found, and a date that does not exist is not', () => {
  const at = new Date(2097, 0, 1).getTime(); // 2100 is no leap year
  assert.equal(nextCronTime('30 4 29 2 *', at), new Date(2104, 1, 29, 4, 30).getTime());
  const t0 = Date.now();
  assert.equal(nextCronTime('0 0 31 2 *', at), null);
  assert.ok(Date.now() - t0 < 1000);
});

test('a task whose start could not be saved is tried again', async () => {
  const db = openDb(':memory:'); let runs = 0;
  let t = new Date(2026, 6, 1, 10, 0).getTime();
  const s = createScheduler({ db, now: () => t });
  s.register({ key: 'x', label: 'X', cron: () => '0 11 * * *', run: async () => { runs++; } });
  s.tick(); t += 3600_000;
  db.exec("CREATE TRIGGER a BEFORE INSERT ON schedule_state BEGIN SELECT RAISE(ABORT,'busy'); END; CREATE TRIGGER b BEFORE UPDATE ON schedule_state BEGIN SELECT RAISE(ABORT,'busy'); END");
  try { s.tick(); } catch { /* the next pass */ }
  await new Promise((r) => setImmediate(r));
  assert.equal(runs, 0); assert.equal(s.list()[0].running, false);
  db.exec('DROP TRIGGER a; DROP TRIGGER b'); t += 60_000;
  s.tick(); await new Promise((r) => setImmediate(r));
  assert.equal(runs, 1);
});

test('settings that may be empty can be emptied', () => {
  assert.deepEqual(validateSettings({ comicvineKeys: '', sourcePriority: '', releaseProviderUrl: '' }), { comicvineKeys: '', sourcePriority: '', releaseProviderUrl: '' });
  assert.equal('downloadsDir' in validateSettings({ downloadsDir: '' }), false);
});

test('a renamed series is found by its new name, and not the old, before the index has it', async () => {
  const { db, id } = seed();
  await fillSearchIndex(db);
  const find = (search) => collectionSeries(db, { search }).map((r) => r.id);
  assert.deepEqual(find('saga'), [id]);
  db.prepare("UPDATE cv_series SET name='Descender' WHERE comicvine_id=1").run();
  db.prepare("UPDATE series SET title='Descender' WHERE id=?").run(id);
  assert.deepEqual(find('image descend'), [id]);
  assert.deepEqual(find('saga'), []);
});

test('the direct filters agree with the full ones', () => {
  const { db, id } = seed();
  const other = upsertSeries(db, { title: 'Bone', url: 'x:2' });
  upsertLibraryFile(db, { path: '/b.cbz', dir: '/', name: 'b.cbz', size: 1, mtime: 1, valid: 1, series_id: other });
  db.prepare("UPDATE cv_series SET metron_status='Ongoing' WHERE comicvine_id=1").run();
  for (const filter of ['monitored', 'unmonitored', 'empty', 'ongoing', 'ended']) {
    const page = collectionPage(db, { filter, limit: 50 });
    assert.deepEqual(page.rows.map((r) => r.id).sort(), collectionSeries(db, { filter }).map((r) => r.id).sort(), filter);
  }
  assert.deepEqual(collectionPage(db, { filter: 'empty', limit: 50 }).rows.map((r) => r.id), [id]);
});

test('statistics and the full list computed on the worker are the same; a type filter gives its total', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'everyday-'));
  const { db } = seed(path.join(dir, 'a.db'));
  const app = createApp({ db, openApiBeforeSetup: true, stats: () => ({}), state: { queue: {}, crawl: {} } });
  initCountWorker(db.name);
  const srv = app.listen(0); await new Promise((r) => srv.once('listening', r));
  try {
    const args = { sources: metadataInUse({}) };
    assert.deepEqual(JSON.parse(JSON.stringify(await workerCall('stats', args))), JSON.parse(JSON.stringify(collectionStats(db, {}, args))));
    const get = async (p) => (await fetch(`http://127.0.0.1:${srv.address().port}${p}`)).json();
    assert.deepEqual((await get('/api/collection')).map((r) => r.title), collectionSeries(db, {}).map((r) => r.title));
    const c = await get('/api/collection/counts?filter=comics');
    assert.equal((c.counts || c).comics, 1, JSON.stringify(c));
  } finally { srv.close(); srv.closeAllConnections(); initCountWorker(null); db.close(); }
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); // the worker may still hold it on Windows
});

test('"new issues only" reads a number with a space around it', () => {
  const { db, id } = seed();
  setMonitor(db, id, 'new', { from: 3 });
  db.prepare("UPDATE cv_issues SET issue_number=' 5 ' WHERE comicvine_id=5").run();
  assert.equal(policyWants(db, id, 5), true);
  db.prepare("UPDATE cv_issues SET issue_number='12 A' WHERE comicvine_id=5").run();
  assert.equal(policyWants(db, id, 5), true);
  db.prepare("UPDATE cv_issues SET issue_number='#12' WHERE comicvine_id=5").run();
  setMonitor(db, id, 'new', { from: 12 });
  assert.equal(policyWants(db, id, 5), true);
  setMonitor(db, id, 'new', { from: 13 });
  assert.equal(policyWants(db, id, 5), false);
  setMonitor(db, id, 'new', { from: 0 });
  for (const n of ['#12', '¾', '½']) {
    db.prepare('UPDATE cv_issues SET issue_number=? WHERE comicvine_id=5').run(n);
    assert.equal(policyWants(db, id, 5), true, n);
  }
  for (const n of ['2026-Annual', '2026 Annual', '2026Annual']) {
    db.prepare('UPDATE cv_issues SET issue_number=? WHERE comicvine_id=5').run(n);
    assert.equal(policyWants(db, id, 5), false, n);
  }
});

test('a search that is cut off while queueing leaves its issues for the next one', () => {
  const { db } = seed();
  db.exec("CREATE TRIGGER full BEFORE UPDATE OF status ON issues BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const wanted = () => listWantedIssues(db, { lane: 'new' }).items;
  assert.throws(() => queueWanted(db, wanted()), /disk full/);
  db.exec('DROP TRIGGER full');
  assert.equal(wanted().length, 6);
  assert.equal(queueWanted(db, wanted()).length, 6);
  assert.equal(wanted().length, 0);
});

test('a damaged file beside a good one is counted for cleanup, unless one of them is gone', async () => {
  const { db, id } = seed();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'count-'));
  const add = async (name, valid) => { const p = path.join(dir, name); await fs.writeFile(p, 'x'); upsertLibraryFile(db, { path: p, dir, name, size: 1, mtime: 1, valid, series_id: id }); linkFileCvIssue(db, p, 1); return p; };
  await add('Saga 001.cbr', 0); const good = await add('Saga 001.cbz', 1);
  assert.equal((await seriesDetail(db, id)).superseded, 1);
  await fs.rm(good);
  assert.equal((await seriesDetail(db, id)).superseded, 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('many renamed series are found by their new names while the index waits', () => {
  const db = openDb(':memory:');
  const ids = Array.from({ length: 1200 }, (_, i) => { const s = upsertSeries(db, { title: `Oldname ${i}`, url: `cv:${i}` }); setFollowed(db, s, 1); return s; });
  while (updateSearchIndex(db, 500));
  db.prepare("UPDATE series SET title = replace(title, 'Oldname', 'Freshly')").run();
  const found = (search) => collectionPage(db, { search, limit: 5 }).rows.length;
  assert.equal(found('freshly'), 5);
});

test('library folders that were emptied stay empty after a restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'roots-'));
  const load = async (saved) => {
    await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(saved));
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import config from ${JSON.stringify(new URL('../src/config.js', import.meta.url).href)};
      import { loadSettings } from ${JSON.stringify(new URL('../src/settings.js', import.meta.url).href)};
      loadSettings(); console.log('=' + (config.rootFolders || ''));`], { env: { ...process.env, DATA_DIR: dir, ROOT_FOLDERS: '' }, encoding: 'utf8' });
    return /^=(.*)$/m.exec(out)[1];
  };
  assert.equal(await load({ libraryDir: '/old' }), '/old');
  assert.equal(await load({ libraryDir: '/old', rootFolders: '' }), '');
  await fs.rm(dir, { recursive: true, force: true });
});

test('a library type with a hyphen in its id can be filtered on and counted', () => {
  const { db } = seed();
  SERIES_TYPES.push('light-novel');
  try {
    const page = collectionPage(db, { filter: 'light-novel', keys: ['all', 'light-novel'], limit: 10, offset: 0 });
    assert.equal(page.rows.length, 0);
    assert.equal(page.counts['light-novel'], 0);
  } finally { SERIES_TYPES.pop(); }
});
