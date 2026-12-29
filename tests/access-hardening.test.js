// Who may do and see what: plugin routes, bulk actions, search results,
// folders, restricted series, and what leaves the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
process.env.PLUGINS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-access-'));
const { openDb, upsertSeries, upsertLibraryFile, setSeriesRestricted, isSeriesRestricted, createLibrary, getSeriesById, upsertCvIssue, ensureCvIssueRow, recordGrab } = await import('../src/db.js');
const { createApp } = await import('../src/server.js');
const users = await import('../src/users.js');
const { routeAccess, resultMemory, rootOf, withoutServerPaths } = await import('../src/accessrules.js');
const { assertPublicUrl, internalAddress, publicConnect } = await import('../src/sourcekit/http.js');
const { redactSecrets, redactText } = await import('../src/support.js');
const { indexFolderForSeries } = await import('../src/library.js');
const { installPlugin, uninstallPlugin } = await import('../src/plugincatalog.js');
const plugins = await import('../src/plugins.js');
const { searchNewznab } = await import('../src/newznab.js');
const { readCapped } = await import('../src/readcapped.js');

const CAT = new Set(['library.view', 'library.manage', 'downloads.grab']);
const LIB = path.resolve(os.tmpdir(), 'bi-lib');
async function start(extra = {}) {
  const db = openDb(':memory:');
  const calls = [];
  const app = createApp({
    db, state: { queue: {} }, getSettings: () => ({}), saveSettings: (b) => b, runDownloads: async () => {}, prepareRedownload: async () => {},
    checkReleases: () => ({ ok: true }), deleteComic: async (id) => { calls.push(['delete', id]); },
    searchSources: async () => ({ results: [{ source: 's', title: 'A', downloadUrl: 'https://ok.example/a' }] }),
    manualGrabResult: (b) => { calls.push(['grab', b.result.downloadUrl]); return { queued: true }; },
    supportSendMobile: async () => ({ code: 'X' }),
    pluginRoutes: [
      { method: 'get', path: '/shelf/:id1{/:part}', access: 'admin', handler: (req, res) => res.json({ secret: 1 }) },
      { method: 'get', path: '/hello', access: 'public', handler: (req, res) => res.json({ hi: 1 }) },
      { method: 'get', path: '/api/lists/secret/x', access: 'admin', handler: (req, res) => res.json({ secret: 1 }) },
      { method: 'use', path: '/tree', access: 'admin', handler: (req, res) => res.json({ secret: 1 }) },
    ], ...extra,
  });
  const s = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  const base = `http://127.0.0.1:${s.address().port}`;
  createLibrary(db, { name: 'L', type: 'comic', rootFolder: LIB });
  users.createUser(db, { username: 'admin', password: 'admin-pass-1', role: 'admin' });
  users.createRole(db, { name: 'getter', label: 'G', permissions: ['library.view', 'downloads.grab'] }, CAT);
  users.createRole(db, { name: 'keeper', label: 'K', permissions: ['library.view', 'library.manage'] }, CAT);
  const as = {};
  for (const [name, role] of [['admin', 'admin'], ['view', 'viewer'], ['get', 'getter'], ['keep', 'keeper']]) {
    if (name !== 'admin') users.createUser(db, { username: name, password: `${name}-pass-123`, role });
    const id = db.prepare('SELECT id FROM users WHERE username=?').get(name).id;
    const headers = { 'content-type': 'application/json', 'x-api-key': users.createApiKey(db, id) };
    as[name] = async (method, p, body) => { const r = await fetch(base + p, { method, headers, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  }
  return { s, db, base, as, calls };
}

test('a plugin route needs what it declared, whatever its shape or address', async () => {
  const { s, base, as } = await start();
  try {
    for (const p of ['/shelf/3', '/shelf/3/x', '/SHELF/3/x/']) {
      for (const method of ['GET', 'HEAD']) assert.equal((await fetch(base + p, { method })).status, 401, `${method} ${p}`);
      assert.equal((await as.view('GET', p)).status, 403, p);
      assert.equal((await as.admin('GET', p)).status, 200, p);
    }
    assert.equal((await fetch(`${base}/hello`)).status, 200);
    // Also when the address fits one of the app's own rules, or lies below the route's.
    for (const p of ['/api/lists/secret/x', '/tree', '/tree/a/b']) {
      assert.deepEqual([(await fetch(base + p)).status, (await as.view('GET', p)).status, (await as.admin('GET', p)).status], [401, 403, 200], p);
    }
  } finally { s.close(); }
  const of = routeAccess([{ method: 'get', path: '/api/a/:id1', access: 'admin' }, { method: 'all', path: '/api/b/*rest', access: 'x' }, { method: 'post', path: ['/api/c', /^\/api\/d$/], access: 'y' }]);
  assert.deepEqual([of('GET', '/api/a/1'), of('head', '/api/a/1'), of('PUT', '/api/b/1/2'), of('POST', '/api/d'), of('POST', '/api/c/'), of('GET', '/api/z')], ['admin', 'admin', 'x', 'y', 'y', null]);
});

test('each bulk action asks for its own permission', async () => {
  const { s, db, as, calls } = await start();
  try {
    const id = upsertSeries(db, { title: 'A', url: 'cv:1' });
    const bulk = (who, action, extra) => as[who]('POST', '/api/collection/bulk', { ids: [id], action, ...extra }).then((r) => r.status);
    assert.deepEqual([await bulk('get', 'download-missing'), await bulk('keep', 'download-missing'), await bulk('view', 'download-missing')], [200, 403, 403]);
    assert.deepEqual([await bulk('get', 'remove'), await bulk('view', 'constructor'), await bulk('keep', 'remove')], [403, 403, 200]);
    assert.deepEqual([await bulk('view', 'follow'), await bulk('view', 'monitor', { monitor: 'all' })], [200, 403]);
    assert.deepEqual((await Promise.all(['get', 'keep', 'view'].map((w) => as[w]('POST', '/api/releases/check', {})))).map((r) => r.status), [200, 200, 403]);
    assert.deepEqual(calls, [['delete', id]]);
  } finally { s.close(); }
});

test('only a result the server found can be grabbed', async () => {
  const { s, as, calls } = await start();
  try {
    const { body } = await as.get('POST', '/api/search', {});
    const r = body.results[0];
    const grab = (who, result) => as[who]('POST', '/api/search/grab', { seriesId: 1, cvIssueId: 1, result }).then((x) => x.status);
    assert.equal(await grab('get', { source: 's', downloadUrl: 'http://10.0.0.1/' }), 409);
    assert.equal(await grab('get', { ...r, downloadUrl: 'http://10.0.0.1/' }), 200);
    assert.equal(await grab('admin', { source: 's', downloadUrl: 'https://mine.example/' }), 200);
    assert.deepEqual(calls, [['grab', 'https://ok.example/a'], ['grab', 'https://mine.example/']]);
  } finally { s.close(); }
  let t = 0;
  const m = resultMemory({ now: () => t });
  const [a] = m.remember([{ source: 's' }]), [b] = m.remember([{ source: 's' }]);
  assert.notEqual(a.rid, b.rid);
  t = 7 * 3600e3;
  assert.equal(m.recall(a), null);
});

test('restricted series are out of reach for changes too', async () => {
  const { s, db, as, calls } = await start();
  try {
    const id = upsertSeries(db, { title: 'R', url: 'cv:9' });
    setSeriesRestricted(db, id, true);
    for (const p of [`${id}`, `%3${id}`, `0x${id}`]) assert.equal((await as.keep('POST', `/api/collection/${p}/restricted`, { restricted: false })).status, 404, p);
    await as.keep('POST', '/api/collection/bulk', { ids: [id], action: 'remove' });
    assert.deepEqual(calls, []);
    assert.equal(isSeriesRestricted(db, id), true);
    assert.equal((await as.admin('POST', `/api/collection/${id}/restricted`, { restricted: false })).status, 200);
  } finally { s.close(); }
});

test('a series folder stays inside the library, and viewers do not see where that is', async () => {
  const { s, db, as } = await start();
  try {
    const id = upsertSeries(db, { title: 'A', url: 'cv:1' });
    const file = path.join(LIB, 'A', 'A 001.cbz');
    upsertLibraryFile(db, { path: file, dir: path.dirname(file), name: 'A 001.cbz', size: 1, mtime: 1, valid: 1, series_id: id });
    const put = (who, p) => as[who]('POST', `/api/collection/${id}/path`, { path: p }).then((r) => r.status);
    assert.deepEqual([await put('keep', path.resolve(LIB, '..', 'other')), await put('keep', `${LIB}-2`), await put('keep', path.join(LIB, '..', '..')), await put('keep', 'relative')], [403, 403, 403, 403]);
    assert.equal(getSeriesById(db, id).path ?? null, null);
    assert.deepEqual([await put('keep', path.join(LIB, '..A')), await put('admin', path.resolve(LIB, '..', 'other')), await put('keep', null)], [200, 200, 200]);
    const seen = await as.view('GET', `/api/collection/${id}`), full = await as.keep('GET', `/api/collection/${id}`);
    assert.ok(JSON.stringify(full.body).includes('bi-lib'));
    assert.ok(!JSON.stringify(seen.body).includes('bi-lib'), JSON.stringify(seen.body));
    assert.ok(!JSON.stringify((await as.view('GET', '/api/libraries')).body).includes('bi-lib'));
  } finally { s.close(); }
  assert.equal(rootOf(path.join(LIB, 'x'), [LIB]), LIB);
  const two = withoutServerPaths({ files: [{ path: path.join(LIB, 'a', '1.cbz') }, { path: path.join(LIB, 'b', '1.cbz') }], url: '/x' }, [LIB]);
  assert.deepEqual(two, { files: [{ path: 'a/1.cbz' }, { path: 'b/1.cbz' }], url: '/x' });
});

test('phones can send a few diagnostics reports an hour, not a flood', async () => {
  const { s, as } = await start();
  try {
    const codes = []; for (let i = 0; i < 6; i++) codes.push((await as.view('POST', '/api/support/mobile', { a: 1 })).status);
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
    assert.equal((await as.get('POST', '/api/support/mobile', { a: 1 })).status, 200);
  } finally { s.close(); }
});

test('internal addresses are refused in every spelling, by name and after a redirect', async () => {
  const was = process.env.BACKISSUE_ALLOW_INTERNAL_FETCH;
  delete process.env.BACKISSUE_ALLOW_INTERNAL_FETCH;
  const site = http.createServer((q, r) => r.end('inside')); await new Promise((r) => site.listen(0, '127.0.0.1', r));
  try {
    for (const h of ['127.1', '2130706433', '0x7f.1', 'localhost.', 'a.localhost', '100.64.0.1', '0.1.2.3', '[::ffff:10.0.0.1]', '[::ffff:7f00:1]', '[::127.0.0.1]', '[64:ff9b::a00:1]', '[2002:a00:1::]', '[fe90::1]', '[fd00::1]', '[::]']) {
      assert.throws(() => assertPublicUrl(`http://${h}/`), /internal/, h);
    }
    for (const ip of ['1.1.1.1', '172.32.0.1', '2606:4700::1111', '::ffff:1.1.1.1', '64:ff9b::101:101']) assert.equal(internalAddress(ip), false, ip);
    const { port } = site.address();
    for (const hostname of ['127.0.0.1', 'localhost']) {
      const err = await new Promise((r) => publicConnect({ hostname, host: `${hostname}:${port}`, protocol: 'http:', port }, (e, sock) => { sock?.destroy(); r(e); }));
      assert.match(String(err?.message), /internal address/, hostname);
    }
  } finally { site.close(); if (was != null) process.env.BACKISSUE_ALLOW_INTERNAL_FETCH = was; }
});

test('a support package holds no webhook address or app key', () => {
  const key = `bi_${'a1'.repeat(20)}`;
  const out = JSON.stringify([redactSecrets({ notifyWebhookUrl: 'https://chat.example/hook/SECRET', notifyNtfyUrl: 'https://push.example/SECRET', notifyTelegramChat: 'SECRET', cvBaseUrl: 'https://keep.example', notifyWebhookEvents: 'keep-events' }),
    redactText(`POST https://discord.com/api/webhooks/1/SECRET failed; https://api.telegram.org/botSECRET/x; key ${key}`)]);
  assert.ok(!out.includes('SECRET') && !out.includes(key), out);
  assert.ok(out.includes('keep.example') && out.includes('keep-events'));
});

const bundle = async (files) => { const z = new JSZip(); for (const [n, c] of Object.entries(files)) z.file(n, c); return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }); };
const INDEX = 'export default () => {};';
test('installs of one plugin wait for each other, and an oversized one is refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-inst-'));
  let busy = 0, most = 0;
  const buf = await bundle({ 'index.js': INDEX, 'package.json': '{"dependencies":{"x":"1"}}' });
  const opts = { dir, fetchImpl: async () => ({ ok: true, arrayBuffer: async () => buf }), npmInstall: async () => { most = Math.max(most, ++busy); await new Promise((r) => setTimeout(r, 20)); busy--; } };
  await Promise.all([1, 2, 3].map(() => installPlugin({ id: 'p', download: 'x' }, opts)));
  assert.equal(most, 1);
  assert.deepEqual(fs.readdirSync(dir), ['p']);
  await assert.rejects(installPlugin({ id: 'q', download: 'x' }, { dir, fetchImpl: async () => new Response('x', { headers: { 'content-length': String(1 << 30) } }) }), /more data than allowed/);
  const many = await bundle(Object.fromEntries([['index.js', INDEX], ...Array.from({ length: 20_001 }, (_, i) => [`f${i}`, ''])]));
  await assert.rejects(installPlugin({ id: 'q', download: 'x' }, { dir, fetchImpl: async () => new Response(many) }), /too large/);
  assert.deepEqual(fs.readdirSync(dir), ['p']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an interrupted update gets the previous plugin back, and leftovers still go', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-back-'));
  const put = (n, v) => { fs.mkdirSync(path.join(dir, n)); fs.writeFileSync(path.join(dir, n, 'index.js'), `export default () => {}; // ${v}`); };
  put('.lost.old-100', 'older'); put('.lost.old-200', 'newer'); put('.fine.old-1', 'x'); put('fine', 'y'); fs.mkdirSync(path.join(dir, '.lost.installing'));
  assert.deepEqual((await plugins.loadPluginsFromDir(dir)).sort(), ['fine', 'lost']);
  assert.match(fs.readFileSync(path.join(dir, 'lost', 'index.js'), 'utf8'), /newer/);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => /^\../.test(n)), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a plugin that fails while starting leaves nothing running', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-fail-'));
  fs.mkdirSync(path.join(dir, 'half'));
  fs.writeFileSync(path.join(dir, 'half', 'index.js'), `export default (api) => {
    api.registerMessages({ xx: { half: { a: 'b' } } }); api.registerRoute('get', '/api/half', () => {}); api.registerNotifier(() => {}); api.onMediaDownload(() => {}); api.registerLibraryType({ id: 'halftype', selfDescribed: true });
    api.registerCredentialProvider(() => {}); api.registerMetadataProvider({ id: 'halfmeta', label: 'H', idRange: [2e9, 2.1e9], makeClient: () => ({}) }); throw new Error('nope'); };`);
  const { SERIES_TYPES, SELF_DESCRIBED_TYPES } = await import('../src/db.js');
  const { registeredProviders } = await import('../src/metadata.js');
  const { registeredBlocks } = await import('../src/metadata.js');
  const count = () => [Object.keys(plugins.registeredMessages()), registeredBlocks, plugins.registeredRoutes(), plugins.registeredNotifiers(), plugins.registeredMediaListeners(), plugins.registeredCredentialProviders(), SERIES_TYPES, [...SELF_DESCRIBED_TYPES], registeredProviders, plugins.pluginLibraryTypes()].map((l) => l.length);
  const before = count();
  assert.deepEqual(await plugins.loadPluginsFromDir(dir), []);
  assert.deepEqual(count(), before);
  const info = plugins.pluginCatalog().find((p) => p.name === 'half');
  assert.match(info.error, /nope/); assert.equal(info.counts.routes, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an install npm did not finish is not taken for complete', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-deps-'));
  const at = (...p) => { const f = path.join(dir, 'p', ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); return f; };
  fs.writeFileSync(at('package.json'), '{"dependencies":{"a":"1"}}'); fs.writeFileSync(at('node_modules', 'a', 'package.json'), '{}');
  let runs = 0; const spawn = () => { runs++; return { status: 1 }; };
  plugins.ensurePluginDeps(dir, 'p', spawn);
  const lock = (o) => fs.writeFileSync(at('node_modules', '.package-lock.json'), JSON.stringify({ packages: o }));
  lock({ 'node_modules/a': {}, 'node_modules/b': {} }); plugins.ensurePluginDeps(dir, 'p', spawn);
  assert.equal(runs, 2);
  lock({ 'node_modules/a': {}, 'node_modules/b': { optional: true } }); plugins.ensurePluginDeps(dir, 'p', spawn);
  assert.equal(runs, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an indexer reply is only read up to a limit', async () => {
  let sent = 0;
  const endless = () => new Response(new ReadableStream({ pull(c) { sent += 1 << 20; c.enqueue(new Uint8Array(1 << 20)); } }));
  await assert.rejects(readCapped(endless(), 3 << 20), /more data than allowed \(3 MB\)/);
  assert.ok(sent <= 6 << 20);
  sent = 0;
  assert.deepEqual(await searchNewznab([{ name: 'n', url: 'http://x/api', apiKey: 'k' }], 'q', { fetchImpl: async () => endless() }), []);
  assert.ok(sent < 40 << 20);
});

test('a restricted series can not be reached through its issues, a search or the queue', async () => {
  const { s, db, as, calls } = await start();
  try {
    const id = upsertSeries(db, { title: 'A', url: 'cv:1' }), open = upsertSeries(db, { title: 'B', url: 'cv:2' });
    db.prepare('UPDATE series SET cv_id=100 WHERE id=?').run(id);
    upsertCvIssue(db, { id: 11, cv_series_id: 100, number: '1', name: 'One' });
    const row = ensureCvIssueRow(db, { seriesId: id, cvIssueId: 11, number: '1', title: 'One' });
    const grab = recordGrab(db, { source: 's', downloadId: 'x', title: 'A', kind: 'pack', seriesId: id });
    setSeriesRestricted(db, id, true);
    const result = (await as.get('POST', '/api/search', {})).body.results[0];
    const tries = [
      ['get', '/api/search/grab', { seriesId: id, cvIssueId: 11, result }], ['get', '/api/search/grab', { seriesId: open, cvIssueId: 11, result }],
      ['get', '/api/packs/grab', { seriesId: id, result }], ['get', '/api/releases/download', { seriesId: id, number: '1' }],
      ['get', `/api/collection/${open}/download`, { cvIssueIds: [11] }], ['get', '/api/redownload', { issueIds: [row] }],
      ['get', `/api/queue/cancel/${row}`, {}], ['get', `/api/grabs/${grab}/cancel`, {}],
      ['keep', '/api/issue/11/metadata', { reset: true }], ['keep', '/api/issue/%31%31/metadata', { reset: true }], ['keep', '/api/issue/0xb/metadata', { reset: true }],
      ['get', `/api/queue/cancel/0x${row.toString(16)}`, {}], ['keep', `/api/grabs/%3${grab}/cancel`, {}], ['get', `/api/queue/cancel/${row}/`, {}],
      ['keep', '/api/collection/add-cv', { comicvineId: 100 }], ['keep', '/api/import/candidate/1/match', { cvId: 100 }],
    ];
    for (const [who, p, body] of tries) assert.equal((await as[who]('POST', p, body)).status, 404, p);
    assert.deepEqual(calls, []);
    assert.equal((await as.admin('POST', '/api/issue/11/metadata', { reset: true })).status, 200);
  } finally { s.close(); }
});

test('a role with one permission can use the bulk action it is for', async () => {
  const { s, db, as } = await start();
  try {
    const id = upsertSeries(db, { title: 'A', url: 'cv:1' });
    db.prepare("UPDATE roles SET permissions='[\"downloads.grab\"]' WHERE name='getter'").run();
    db.prepare("UPDATE roles SET permissions='[\"library.manage\"]' WHERE name='keeper'").run(); users.clearRoleCache();
    const bulk = (who, action) => as[who]('POST', '/api/collection/bulk', { ids: [id], action }).then((r) => r.status);
    assert.deepEqual([await bulk('get', 'download-missing'), await bulk('keep', 'remove'), await bulk('get', 'follow')], [200, 200, 403]);
  } finally { s.close(); }
});

test('a series can not be given the whole library, and keeps out of the folder of another', async () => {
  const { s, db, as } = await start();
  try {
    const a = upsertSeries(db, { title: 'A', url: 'cv:1' }), b = upsertSeries(db, { title: 'B', url: 'cv:2' });
    const set = (p) => as.keep('POST', `/api/collection/${a}/path`, { path: p }).then((r) => r.status);
    assert.deepEqual([await set(LIB), await set(`${LIB}${path.sep}.. `), await set(path.dirname(LIB)), await set(path.join(LIB, 'A'))], [403, 403, 403, 200]);
    assert.ok(!JSON.stringify((await as.view('GET', '/api/status')).body).includes('bi-lib'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-nest-'));
    fs.mkdirSync(path.join(dir, 'B'));
    for (const f of ['A 001.cbz', path.join('B', 'B 001.cbz')]) fs.writeFileSync(path.join(dir, f), await new JSZip().file('1.jpg', 'x').generateAsync({ type: 'nodebuffer' }));
    db.prepare('UPDATE series SET path=? WHERE id=?').run(path.join(dir, 'B'), b);
    await indexFolderForSeries({ db, dir: path.join(dir, 'B'), seriesId: b });
    await indexFolderForSeries({ db, dir, seriesId: a });
    // Nor when that folder was never set, for a series that is followed.
    db.prepare('UPDATE series SET path=NULL, followed=1 WHERE id=?').run(b);
    await indexFolderForSeries({ db, dir, seriesId: a });
    assert.deepEqual(db.prepare('SELECT name, series_id FROM library_files ORDER BY name').all(), [{ name: 'A 001.cbz', series_id: a }, { name: 'B 001.cbz', series_id: b }]);
    // Nor in the very same folder.
    await indexFolderForSeries({ db, dir: path.join(dir, 'B'), seriesId: a });
    assert.equal(db.prepare("SELECT series_id FROM library_files WHERE name='B 001.cbz'").get().series_id, b);
    // Nor from a second folder of that series.
    fs.mkdirSync(path.join(dir, 'C'));
    fs.copyFileSync(path.join(dir, 'A 001.cbz'), path.join(dir, 'C', 'C 001.cbz'));
    await indexFolderForSeries({ db, dir: path.join(dir, 'C'), seriesId: b });
    await indexFolderForSeries({ db, dir, seriesId: a });
    assert.equal(db.prepare("SELECT series_id FROM library_files WHERE name='C 001.cbz'").get().series_id, b);
  } finally { s.close(); }
});

test('a removed plugin stays removed, whatever an update left behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-gone-'));
  for (const n of ['x', '.x.old-123', 'x.y', '.x.y.old-5']) { fs.mkdirSync(path.join(dir, n)); fs.writeFileSync(path.join(dir, n, 'index.js'), 'export default () => {}'); }
  assert.equal((await uninstallPlugin('x', { dir })).removed, true);
  await plugins.loadPluginsFromDir(dir);
  assert.ok(!fs.existsSync(path.join(dir, 'x')) && fs.existsSync(path.join(dir, 'x.y')));
  // Removed while its update is still running: the removal comes last.
  const zip = await new JSZip().file('index.js', 'export default () => {}').generateAsync({ type: 'nodebuffer' });
  const install = installPlugin({ id: 'z', download: 'x' }, { dir, fetchImpl: async () => { await new Promise((r) => setTimeout(r, 50)); return new Response(zip); } });
  assert.equal((await uninstallPlugin('z', { dir })).removed, true);
  await install;
  assert.ok(!fs.existsSync(path.join(dir, 'z')));
});

test('clearing or retrying the queue leaves what the caller can not see', async () => {
  const { s, db, as } = await start();
  try {
    const rows = ['A', 'B'].map((n, i) => { const id = upsertSeries(db, { title: n, url: `cv:${i}` }); if (i) setSeriesRestricted(db, id, true); return ensureCvIssueRow(db, { seriesId: id, cvIssueId: i + 1, number: '1', title: n }); });
    const all = (st) => db.prepare('UPDATE issues SET status=?').run(st), now = () => rows.map((r) => db.prepare('SELECT status FROM issues WHERE id=?').get(r).status);
    all('queued'); await as.get('POST', '/api/queue/clear', {}); assert.deepEqual(now(), ['pending', 'queued']);
    all('failed'); await as.keep('POST', '/api/clear-failed', {}); assert.deepEqual(now(), ['pending', 'failed']);
    all('queued'); await as.admin('POST', '/api/queue/clear', {}); assert.deepEqual(now(), ['pending', 'pending']);
  } finally { s.close(); }
  assert.deepEqual(withoutServerPaths({ url: `local:${path.join(LIB, 'A')}` }, [LIB]), { url: 'local:A' });
  assert.equal(withoutServerPaths({ error: `EACCES: permission denied, open '${path.join(LIB, 'A', '1.cbz')}'` }, [LIB]).error, `EACCES: permission denied, open '${path.join('A', '1.cbz')}'`);
});

test('two series in one folder each keep their own files', async () => {
  const { s, db } = await start();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-shared-'));
  try {
    const [a, b] = ['A', 'B'].map((n) => { const id = upsertSeries(db, { title: n, url: `cv:${n}` }); db.prepare('UPDATE series SET path=? WHERE id=?').run(dir, id); return id; });
    const file = path.join(dir, 'B 001.cbz');
    fs.writeFileSync(file, await new JSZip().file('1.jpg', 'x').generateAsync({ type: 'nodebuffer' }));
    await indexFolderForSeries({ db, dir, seriesId: b });
    await indexFolderForSeries({ db, dir, seriesId: a });
    assert.equal(db.prepare('SELECT series_id FROM library_files').get().series_id, b);
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
