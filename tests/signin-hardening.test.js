// The ways signing in, accounts and one bad file could stop or slow the whole
// server, and the account rules around single sign-on.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import JSZip from 'jszip';
import config from '../src/config.js';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import * as users from '../src/users.js';
import * as lists from '../src/lists.js';
import { readArchiveInfo } from '../src/archive.js';
import { pluginApi } from '../src/plugins.js';

const makeDb = () => { const db = openDb(':memory:'); users.initUserTables(db); lists.initListTables(db); return db; };
const serve = (db) => new Promise((res) => {
  const app = createApp({ db, state: { queue: {} }, getSettings: () => ({}), saveSettings: (b) => b,
    prepareRedownload: async () => {}, runDownloads: async () => {}, pluginRoutes: [] });
  const s = app.listen(0, () => res({ s, app, base: `http://localhost:${s.address().port}` }));
});
const basic = (u, p) => ({ authorization: 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64') });
const json = { 'content-type': 'application/json' };
beforeEach(() => { users.clearAuthThrottle(); users.clearBasicCache(); });

test('metadata that unpacks to something huge is left unread, and the comic still opens', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bomb-'));
  const z = new JSZip();
  z.file('001.jpg', 'x');
  z.file('ComicInfo.xml', `<ComicInfo><Series>${'x'.repeat(30 << 20)}</Series></ComicInfo>`);
  z.file('002.jpg', 'x');
  const buf = await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const p = path.join(dir, 'a.cbz');
  await fs.writeFile(p, buf);
  let info = await readArchiveInfo(p);
  assert.deepEqual([info.ok, info.pageCount, info.hasComicInfo, info.comicInfo], [true, 2, true, null]);
  // The stated size can lie.
  const lied = Buffer.from(buf);
  for (let i = 0; (i = lied.indexOf(Buffer.from('ComicInfo.xml'), i + 1)) > 0;) if (lied.readUInt32LE(i - 46) === 0x02014b50) lied.writeUInt32LE(100, i - 22);
  assert.ok(!lied.equals(buf));
  await fs.writeFile(p, lied);
  info = await readArchiveInfo(p);
  assert.equal(info.comicInfo?.series ?? null, null);
  // Beside the file too.
  await fs.writeFile(p, await new JSZip().file('001.jpg', 'x').generateAsync({ type: 'nodebuffer' }));
  await fs.writeFile(path.join(dir, 'a.xml'), `<ComicInfo><Series>${'x'.repeat(9 << 20)}</Series></ComicInfo>`);
  info = await readArchiveInfo(p);
  assert.deepEqual([info.ok, info.comicInfo], [true, null]);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a new sign-on account whose name is taken at the length limit gets a free one', () => {
  const db = makeDb();
  const name = 'a'.repeat(32);
  const got = Array.from({ length: 12 }, (_, i) => users.createExternalUser(db, { username: name, email: `u${i}@x.io` }).username);
  assert.equal(new Set(got).size, 12);
  assert.ok(got.every((n) => n.length <= 32));
  assert.equal(got[11], 'a'.repeat(30) + '11');
});

test('the watchdog works when its settings are missing or nonsense', async () => {
  const mod = new URL('../src/watchdog.js', import.meta.url).href;
  // The server passes undefined when nothing is configured.
  const run = (opts) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { startWatchdog } from ${JSON.stringify(mod)};
      const w = startWatchdog(${opts});
      console.log(JSON.stringify(w.settings)); w.stop();`], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.on('exit', () => resolve(JSON.parse(out)));
  });
  const defaults = { stallMs: 120000, checkMs: 5000 };
  assert.deepEqual(await run('{ stallMs: undefined }'), defaults);
  assert.deepEqual(await run('{ stallMs: NaN, pingMs: -1 }'), defaults);
});

test('a burst of wrong passwords is mostly turned away without being checked', async () => {
  const db = makeDb();
  users.createUser(db, { username: 'admin', password: 'password123', role: 'admin' });
  const { s, base } = await serve(db);
  try {
    // A client already signed in from this address keeps working throughout.
    const mine = { headers: basic('admin', 'password123') };
    assert.equal((await fetch(`${base}/api/lists`, mine)).status, 200);
    let one = Date.now(); await users.verifyCredentialsAsync(db, 'nobody', 'wrong-wrong'); one = Date.now() - one;
    const t0 = Date.now();
    const burst = Array.from({ length: 120 }, (_, i) => fetch(`${base}/api/lists`, { headers: basic(`nobody${i}`, 'wrong-wrong') }).then((r) => r.status));
    const quick = Date.now();
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const waited = Date.now() - quick;
    assert.ok((await Promise.all(burst)).every((c) => c === 401));
    const took = Date.now() - t0;
    assert.ok(took < 45 * one + 1500, `about 30 checks, not 120 (${took} ms, one takes ${one} ms)`);
    assert.ok(waited < 3000, `the server keeps answering (${waited} ms)`);
    assert.equal((await fetch(`${base}/api/lists`, mine)).status, 200);
    // The address is locked for new sign-ins now, on the form as well.
    const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ username: 'admin', password: 'password123' }) });
    assert.equal(r.status, 429);
  } finally { s.close(); }
});

test('a flood of made-up names does not free a locked one', () => {
  for (let i = 0; i < 5; i++) users.authFailed('ip|target');
  assert.ok(users.authBlockedFor('ip|target') > 0);
  for (let i = 0; i < 25_000; i++) users.authFailed(`ip|n${i}`);
  assert.ok(users.authBlockedFor('ip|target') > 0);
});

test('a remembered Basic sign-in follows the account: role, switch-off, password', async () => {
  const db = makeDb();
  users.createUser(db, { username: 'admin', password: 'password123', role: 'admin' });
  const u = users.createUser(db, { username: 'ann', password: 'password123', role: 'trusted' });
  const get = () => users.verifyBasic(db, 'ann', 'password123');
  assert.equal((await get()).role, 'trusted');
  users.setRole(db, u.id, 'viewer');
  assert.equal(users.basicCached(db, 'ann', 'password123').role, 'viewer');
  users.setPassword(db, u.id, 'another-password');
  assert.equal(users.basicCached(db, 'ann', 'password123'), null);
  assert.equal(await get(), null);
});

test('a provider Basic sign-in follows the account and does not count as failures', async () => {
  const db = makeDb();
  users.createUser(db, { username: 'admin', password: 'password123', role: 'admin' });
  let calls = 0;
  pluginApi.registerCredentialProvider(async (name, pw) => { calls++; return name === 'ext' && pw === 'pw' ? { provider: 'p', subject: '1', email: 'e@x.io', name: 'ext' } : null; });
  const { s, base } = await serve(db);
  try {
    const get = () => fetch(`${base}/api/lists`, { headers: basic('ext', 'pw') }).then((r) => r.status);
    assert.deepEqual(await Promise.all(Array.from({ length: 40 }, get)), Array(40).fill(200));
    for (let i = 0; i < 40; i++) assert.equal(await get(), 200);
    const before = calls;
    const id = db.prepare("SELECT id FROM users WHERE username='ext'").get().id;
    users.setDisabled(db, id, true);
    assert.equal(await get(), 401, 'switched off right away');
    users.setDisabled(db, id, false);
    assert.equal(await get(), 200);
    assert.ok(calls >= before);
  } finally { s.close(); }
});

test('linking a sign-on by an email the account typed in ends its old ways in', () => {
  const db = makeDb();
  const mk = (n, role) => users.createUser(db, { username: n, password: 'password123', role });
  const mallory = mk('mallory', 'viewer');
  users.updateEmail(db, mallory.id, 'Victim@x.io');
  const session = users.createSession(db, mallory.id), key = users.createApiKey(db, mallory.id);
  const got = users.resolveExternalUser(db, { provider: 'sso', subject: 'v', email: 'victim@x.io' });
  assert.equal(got.id, mallory.id);
  assert.equal(users.verifyCredentials(db, 'mallory', 'password123'), null);
  assert.equal(users.sessionUser(db, session), null);
  assert.equal(users.apiKeyUser(db, key), null);
  // An administrator keeps the password for when the provider is down.
  const boss = mk('boss', 'admin');
  users.updateEmail(db, boss.id, 'boss@x.io');
  assert.equal(users.resolveExternalUser(db, { provider: 'sso', subject: 'b', email: 'boss@x.io' }).id, boss.id);
  assert.ok(users.verifyCredentials(db, 'boss', 'password123'));
  // Someone who signs in through a provider already, and typed in another
  // person's address, does not get that person's sign-on.
  const eve = users.resolveExternalUser(db, { provider: 'sso', subject: 'eve', email: 'eve@x.io' });
  users.updateEmail(db, eve.id, 'carol@x.io');
  const carol = users.resolveExternalUser(db, { provider: 'sso', subject: 'carol', email: 'carol@x.io' });
  assert.notEqual(carol.id, eve.id);
  assert.equal(users.resolveExternalUser(db, { provider: 'sso', subject: 'carol', email: 'carol@x.io' }).id, carol.id);
  // An address a provider vouched for links a second provider as before.
  const dan = users.resolveExternalUser(db, { provider: 'sso', subject: 'dan', email: 'dan@x.io' });
  assert.equal(users.resolveExternalUser(db, { provider: 'other', subject: 'd2', email: 'DAN@x.io' }).id, dan.id);
  // Letter case does not make an address free.
  assert.throws(() => users.updateEmail(db, boss.id, 'DAN@X.io'), /already linked/);
});

test('a deleted account leaves no sign-on link, and its shared lists get an owner', async () => {
  const db = makeDb();
  users.createUser(db, { username: 'admin', password: 'password123', role: 'admin' });
  const ext = users.resolveExternalUser(db, { provider: 'sso', subject: 's', email: 's@x.io' });
  const shared = lists.createList(db, ext.id, 'shared'), own = lists.createList(db, ext.id, 'own');
  lists.setListPublic(db, ext.id, shared, true);
  const { s, base } = await serve(db);
  try {
    const r = await fetch(`${base}/api/users/${ext.id}`, { method: 'DELETE', headers: basic('admin', 'password123') });
    assert.equal(r.status, 200);
  } finally { s.close(); }
  assert.deepEqual(db.prepare('SELECT id, user_id FROM reading_lists').all(), [{ id: shared, user_id: 1 }]);
  assert.ok(own);
  const a = users.resolveExternalUser(db, { provider: 'sso', subject: 's', email: 's@x.io' });
  const b = users.resolveExternalUser(db, { provider: 'sso', subject: 's', email: 's@x.io' });
  assert.equal(a.id, b.id, 'one new account, not one per sign-in');
});

test('a refused account edit saves nothing', async () => {
  const db = makeDb();
  users.createUser(db, { username: 'admin', password: 'password123', role: 'admin' });
  const u = users.createUser(db, { username: 'ann', password: 'password123', role: 'viewer' });
  const { s, base } = await serve(db);
  try {
    const r = await fetch(`${base}/api/users/${u.id}`, { method: 'PATCH', headers: { ...json, ...basic('admin', 'password123') }, body: JSON.stringify({ role: 'trusted', disabled: true, password: 'short' }) });
    assert.equal(r.status, 400);
    const now = users.getUser(db, u.id);
    assert.deepEqual([now.role, now.disabled], ['viewer', 0]);
  } finally { s.close(); }
});

test('cookie writes from another site are refused; a broken Referer is not an error', async () => {
  const db = makeDb();
  const u = users.createUser(db, { username: 'admin', password: 'password123', role: 'admin' });
  const cookie = `bi_session=${users.createSession(db, u.id)}`;
  const { s, base } = await serve(db);
  try {
    const post = (headers) => fetch(`${base}/api/lists`, { method: 'POST', headers: { ...json, ...headers }, body: '{"name":"x"}' }).then((r) => r.status);
    assert.equal(await post({ cookie, 'sec-fetch-site': 'same-site' }), 403);
    assert.equal(await post({ cookie, 'sec-fetch-site': 'cross-site' }), 403);
    assert.equal(await post({ cookie, 'sec-fetch-site': 'same-origin' }), 200);
    assert.equal(await post({ cookie }), 200);
    const via = (origin, host) => post({ cookie, origin, 'x-forwarded-host': host });
    assert.equal(await via('http://blog.home.example', 'comics.home.example'), 403);
    assert.equal(await via('http://comics.home.example', 'comics.home.example:8787'), 200);
    assert.equal(await via('http://comics.home.example', '192.168.1.5:8787'), 200, 'a proxy that changes the host name');
    assert.equal(await post({ ...basic('admin', 'password123'), referer: 'not a url' }), 403);
  } finally { s.close(); }
});

test('open registration is limited per address', async () => {
  const db = makeDb();
  const was = config.allowRegistration;
  config.allowRegistration = true;
  const { s, base } = await serve(db);
  try {
    const reg = (i) => fetch(`${base}/api/auth/register`, { method: 'POST', headers: json, body: JSON.stringify({ username: `user${i}`, password: 'password123' }) }).then((r) => r.status);
    const codes = [];
    for (let i = 0; i < 13; i++) codes.push(await reg(i));
    assert.deepEqual(codes, [...Array(11).fill(200), 429, 429]); // the first one is the admin
  } finally { config.allowRegistration = was; s.close(); }
});

test('TRUST_PROXY is read in any letter case, and nonsense does not stop the start', async () => {
  const read = (v) => new Promise((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', `import c from ${JSON.stringify(new URL('../src/config.js', import.meta.url).href)}; console.log(JSON.stringify(c.trustProxy));`],
      { env: { ...process.env, TRUST_PROXY: v }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.on('exit', () => resolve(JSON.parse(out.trim().split('\n').pop())));
  });
  assert.deepEqual(await Promise.all(['FALSE', 'True', '2', '10.0.0.0/8', ''].map(read)), [false, true, 2, '10.0.0.0/8', false]);
  const was = config.trustProxy;
  config.trustProxy = 'maybe';
  try { const { s } = await serve(makeDb()); s.close(); } finally { config.trustProxy = was; }
});

test('a password changed while the old one is being checked does not let it in', async () => {
  const db = makeDb();
  const u = users.createUser(db, { username: 'ann', password: 'password123', role: 'viewer' });
  const pending = users.verifyBasic(db, 'ann', 'password123');
  users.setPassword(db, u.id, 'another-password');
  assert.equal(await pending, null);
  assert.equal(users.basicCached(db, 'ann', 'password123'), null);
  const again = users.verifyBasic(db, 'ann', 'another-password');
  users.setDisabled(db, u.id, true);
  assert.equal(await again, null);
});

test('accounts linked before this version: old password ends, a second provider can not get around a switched-off account', () => {
  const db = makeDb();
  const old = users.resolveExternalUser(db, { provider: 'a', subject: '1', email: 'ann@x.io' });
  users.setDisabled(db, old.id, true);
  const bob = users.createUser(db, { username: 'bob', password: 'password123', role: 'viewer' });
  users.updateEmail(db, bob.id, 'bob@x.io');
  const key = users.createApiKey(db, bob.id);
  db.prepare("UPDATE api_keys SET created_at='2020-01-01T00:00:00Z'").run();
  users.linkExternalIdentity(db, 'a', '2', bob.id);
  db.exec('ALTER TABLE users DROP COLUMN email_verified'); // as an older version left it
  users.initUserTables(db);
  assert.equal(users.verifyCredentials(db, 'bob', 'password123'), null);
  assert.equal(users.apiKeyUser(db, key), null);
  const n = users.userCount(db);
  assert.equal(users.resolveExternalUser(db, { provider: 'b', subject: '9', email: 'ann@x.io' }).disabled, 1);
  assert.throws(() => users.resolveExternalUser(db, { provider: 'b', subject: '8', email: 'bob@x.io' }), /Sign in that way once/);
  assert.equal(users.userCount(db), n);
  users.resolveExternalUser(db, { provider: 'a', subject: '2', email: 'bob@x.io' }); // the usual way
  assert.equal(users.resolveExternalUser(db, { provider: 'b', subject: '8', email: 'bob@x.io' }).id, bob.id);
});

test('an account that can not be deleted keeps its lists', async () => {
  const db = makeDb();
  users.createUser(db, { username: 'admin', password: 'password123', role: 'admin' });
  const u = users.createUser(db, { username: 'ann', password: 'password123', role: 'viewer' });
  lists.createList(db, u.id, 'mine');
  db.exec("CREATE TRIGGER stop BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const { s, base } = await serve(db);
  try { await fetch(`${base}/api/users/${u.id}`, { method: 'DELETE', headers: basic('admin', 'password123') }); } finally { s.close(); }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reading_lists').get().n, 1);
});

test('the change for linked accounts is made whole or not at all, and ends keys made after the link too', () => {
  const db = makeDb();
  const bob = users.createUser(db, { username: 'bob', password: 'password123', role: 'viewer' });
  users.updateEmail(db, bob.id, 'bob@x.io');
  const key = users.createApiKey(db, bob.id);
  users.linkExternalIdentity(db, 'a', '2', bob.id);
  db.exec("UPDATE api_keys SET created_at='2025-01-01T00:00:00Z'; UPDATE external_identities SET created_at='2024-01-01T00:00:00Z'");
  db.exec('ALTER TABLE users DROP COLUMN email_verified');
  db.exec("CREATE TRIGGER stop BEFORE DELETE ON api_keys BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.throws(() => users.initUserTables(db), /disk full/);
  db.exec('DROP TRIGGER stop');
  users.initUserTables(db); // the next start
  assert.equal(users.verifyCredentials(db, 'bob', 'password123'), null);
  assert.equal(users.apiKeyUser(db, key), null);
});

test('a reader that signs in all right is not locked out by another with an old password', async () => {
  const db = makeDb();
  users.createUser(db, { username: 'ann', password: 'password123', role: 'admin' });
  const { s, base } = await serve(db);
  const as = (pw) => fetch(`${base}/api/lists`, { headers: basic('ann', pw) }).then((r) => r.status);
  try {
    assert.equal(await as('password123'), 200);
    for (let i = 0; i < 8; i++) { assert.equal(await as('old-password'), 401); assert.equal(await as('password123'), 200, `after ${i + 1}`); }
  } finally { s.close(); }
});

test('whoever inherits a shared list can take it back', async () => {
  const db = makeDb();
  users.createUser(db, { username: 'boss', password: 'password123', role: 'admin' });
  const u = users.createUser(db, { username: 'ann', password: 'password123', role: 'viewer' });
  const l = lists.createList(db, u.id, 'mine');
  lists.setListPublic(db, u.id, l.id ?? l, true);
  const { s, base } = await serve(db);
  const set = (v) => fetch(`${base}/api/lists/${l.id ?? l}/public`, { method: 'POST', headers: { ...basic('ann', 'password123'), 'content-type': 'application/json' }, body: JSON.stringify({ public: v }) }).then((r) => r.status);
  try { assert.deepEqual([await set(true), await set(false)], [403, 200]); } finally { s.close(); }
});

test('a second provider linked by an unchecked address has to be vouched for again', () => {
  const db = makeDb();
  const u = users.resolveExternalUser(db, { provider: 'a', subject: '1', email: 'ann@x.io', name: 'ann' });
  users.linkExternalIdentity(db, 'b', '2', u.id);
  db.exec('ALTER TABLE users DROP COLUMN email_verified');
  users.initUserTables(db);
  const second = () => users.resolveExternalUser(db, { provider: 'a', subject: '1', email: 'ann@x.io', name: 'ann' }).id;
  assert.throws(() => users.resolveExternalUser(db, { provider: 'a', subject: '1', email: 'mal@x.io' }), /Sign in that way once/);
  // The first one that vouches for it is right, whichever it is (the other may be retired).
  assert.equal(second(), u.id);
  assert.equal(users.resolveExternalUser(db, { provider: 'b', subject: '2', email: 'ann@x.io' }).id, u.id);
  assert.equal(second(), u.id);
  // The linked one knows no such address: whoever comes with it is somebody else.
  const m = users.resolveExternalUser(db, { provider: 'a', subject: '3', email: 'bob@x.io', name: 'mal' });
  db.prepare('UPDATE users SET email_verified=NULL WHERE id=?').run(m.id);
  users.resolveExternalUser(db, { provider: 'a', subject: '3' });
  assert.notEqual(users.resolveExternalUser(db, { provider: 'b', subject: '4', email: 'bob@x.io', name: 'bob' }).id, m.id);
});

test('extra provider links: settled for administrators too, and not by an account that is switched off', () => {
  const db = makeDb();
  const mk = (n, role) => { const u = users.createUser(db, { username: n, password: 'password123', role }); users.linkExternalIdentity(db, 'a', n, u.id); users.linkExternalIdentity(db, 'b', n, u.id); return u.id; };
  const boss = mk('boss', 'admin'), gone = mk('gone', 'viewer');
  db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(gone);
  const key = users.createApiKey(db, boss), other = users.createApiKey(db, gone);
  db.prepare("UPDATE users SET email='gone@x.io' WHERE id=?").run(gone);
  db.exec('ALTER TABLE users DROP COLUMN email_verified');
  users.initUserTables(db);
  const links = (id) => db.prepare('SELECT provider FROM external_identities WHERE user_id=? ORDER BY provider').all(id).map((r) => r.provider);
  assert.equal(users.apiKeyUser(db, key), null);
  assert.ok(users.verifyCredentials(db, 'boss', 'password123'));
  assert.equal(users.resolveExternalUser(db, { provider: 'a', subject: 'gone', email: 'gone@x.io' }).disabled, 1);
  users.setDisabled(db, gone, false);
  assert.throws(() => users.resolveExternalUser(db, { provider: 'a', subject: 'gone' }), /Sign in that way once/);
  users.updateEmail(db, boss, 'boss@x.io'); // settles nothing
  assert.throws(() => users.resolveExternalUser(db, { provider: 'a', subject: 'boss' }), /Sign in that way once/);
  users.resolveExternalUser(db, { provider: 'b', subject: 'boss' });
  assert.deepEqual([links(boss), links(gone)], [['a', 'b'], ['a', 'b']]);
  // The other one vouches for the address after all: both belong here.
  assert.equal(users.resolveExternalUser(db, { provider: 'a', subject: 'boss', email: 'boss@x.io' }).id, boss);
  assert.equal(users.resolveExternalUser(db, { provider: 'b', subject: 'boss' }).id, boss);
  // Links made since are checked ones: switching off and on leaves them.
  users.resolveExternalUser(db, { provider: 'b', subject: 'gone', email: 'gone@x.io' });
  users.resolveExternalUser(db, { provider: 'c', subject: 'gone', email: 'gone@x.io' });
  users.updateEmail(db, gone, 'new@x.io');
  users.setDisabled(db, gone, true); users.setDisabled(db, gone, false);
  assert.deepEqual(links(gone), ['b', 'c']);
  assert.equal(users.apiKeyUser(db, other), null);
});
