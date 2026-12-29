// Plugin catalog + installer. The app ships with no plugins; this fetches a
// remote catalog manifest, then downloads/verifies/extracts first-party plugin
// bundles into the plugins/ dir. Plugins register routes/jobs/sources at boot,
// so an install/uninstall applies on the next restart (handled by the caller).
//
// Security: bundles come only from the catalog manifest (a trusted URL); each
// download is checksum-verified when the manifest gives a sha256; and zip
// extraction is path-traversal-guarded so a malicious entry can't escape the
// plugin's own folder. Install is admin-gated at the route layer.
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import yauzl from 'yauzl';
import config from './config.js';
import { bytesCapped } from './readcapped.js';
import { pluginsDir, sourcesDir, markDepsComplete } from './plugins.js';

const UA = 'comic-metadata-client/1.0';
const execFileP = promisify(execFile);

// Does the installed plugin declare runtime dependencies that need fetching?
function needsDeps(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return !!(pkg.dependencies && Object.keys(pkg.dependencies).length);
  } catch {
    return false;
  }
}

// Fetch a plugin's deps for the HOST platform — needed for native modules
// (e.g. the reader plugin's sharp), which can't ship portably in a zip.
async function defaultNpmInstall(dir) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  await execFileP(npm, ['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], {
    cwd: dir,
    timeout: 5 * 60 * 1000,
    windowsHide: true,
  });
}

export function catalogUrl() {
  return config.pluginCatalogUrl || 'https://data.backissue.app/plugins/catalog.json';
}

/// Download sites are catalogued and installed the same way plugins are, into
/// sources/ instead of plugins/. Everything below takes a directory so the two
/// share one download → verify → stage → swap path.
export function sourceCatalogUrl() {
  return config.sourceCatalogUrl || 'https://data.backissue.app/sources/catalog.json';
}

// A plugin id is also a folder name — keep it to a safe charset.
function safeId(id) {
  const clean = String(id || '').replace(/[^a-z0-9_-]/gi, '');
  if (!clean) throw new Error('invalid plugin id');
  return clean;
}

// Fetch the remote catalog: { plugins: [{ id, name, description, version,
// download, sha256? }] }. Returns the validated plugin entries.
export async function fetchCatalog({ fetchImpl = fetch, url = catalogUrl(), key = 'plugins' } = {}) {
  const resp = await fetchImpl(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) });
  if (!resp.ok) throw new Error(`catalog request failed (HTTP ${resp.status})`);
  const data = await resp.json();
  const list = Array.isArray(data?.[key]) ? data[key] : [];
  return list.filter((p) => p && p.id && p.download);
}

/// The download sites on offer: same entry shape, plus `content` (what the site
/// carries) and `requires` (e.g. a FlareSolverr service) for the page to show.
export async function fetchSourceCatalog({ fetchImpl = fetch } = {}) {
  return fetchCatalog({ fetchImpl, url: sourceCatalogUrl(), key: 'sources' });
}

// Far above any real bundle: what one install may write to the disk.
const MAX_DOWNLOAD = 200 * 1024 * 1024, MAX_UNPACKED = 500 * 1024 * 1024, MAX_FILES = 20_000;

// Extract a zip buffer into `destDir`, guarding every entry against path
// traversal (a "../" or absolute entry that would escape destDir is rejected).
async function extractZip(buf, destDir) {
  const tooLarge = () => new Error('bundle is too large, refusing to install');
  const zip = await promisify(yauzl.fromBuffer)(buf, { lazyEntries: true });
  try {
    if (zip.entryCount > MAX_FILES) throw tooLarge();
    const root = path.resolve(destDir);
    const open = promisify(zip.openReadStream.bind(zip));
    let unpacked = 0, count = 0;
    const counted = async function* (source) {
      for await (const c of source) { if ((unpacked += c.length) > MAX_UNPACKED) throw tooLarge(); yield c; }
    };
    for (;;) {
      const entry = await new Promise((resolve, reject) => {
        zip.once('entry', resolve); zip.once('end', () => resolve(null)); zip.once('error', reject);
        zip.readEntry();
      });
      zip.removeAllListeners();
      if (!entry) return;
      if (++count > MAX_FILES) throw tooLarge();
      const target = path.resolve(root, entry.fileName);
      // Must stay within destDir (block ../ and absolute escapes).
      if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`unsafe zip entry: ${entry.fileName}`);
      if (/\/$/.test(entry.fileName)) { fs.mkdirSync(target, { recursive: true }); continue; }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // Settles once both ends are closed, so a refused bundle can be removed.
      await pipeline(await open(entry), counted, fs.createWriteStream(target));
    }
  } finally { zip.removeAllListeners(); zip.on('error', () => {}); zip.close(); }
}

// A GitHub-style archive zip wraps everything in one top-level folder; a bare
// bundle has the files at the root. Return whichever dir actually holds the
// plugin (the one containing index.js).
function resolveBundleRoot(dir) {
  if (fs.existsSync(path.join(dir, 'index.js'))) return dir;
  const subs = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (subs.length === 1) {
    const inner = path.join(dir, subs[0].name);
    if (fs.existsSync(path.join(inner, 'index.js'))) return inner;
  }
  return dir; // let the caller's index.js check fail with a clear message
}

// Download, verify, extract and install one catalog entry into plugins/<id>/.
// Returns { id, version }. Throws on any failure, leaving the existing install
// (if any) untouched — the new copy is staged in a temp dir and swapped in last.
const working = new Map(); // folder → the install or removal that has it
async function oneAtATime(dir, id, fn) {
  const full = path.resolve(dir, safeId(id)), key = process.platform === 'win32' ? full.toLowerCase() : full;
  // Two clicks, or two admins: one after the other, in the same folder. The
  // pause lets the caller of the one before note its result first.
  const before = working.get(key);
  const mine = before ? before.catch(() => {}).then(() => new Promise((r) => setImmediate(r))).then(fn) : Promise.resolve().then(fn);
  working.set(key, mine);
  try { return await mine; } finally { if (working.get(key) === mine) working.delete(key); }
}
export async function installPlugin(entry, opts = {}) {
  return oneAtATime(opts.dir || pluginsDir(), entry?.id, () => installNow(entry, opts));
}
async function installNow(entry, { fetchImpl = fetch, npmInstall = defaultNpmInstall, dir = pluginsDir(), what = 'plugin' } = {}) {
  const id = safeId(entry?.id);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, id);
  const staging = path.join(dir, `.${id}.installing`);

  // Bundles can carry a few MB; the timeout covers the body too.
  const resp = await fetchImpl(entry.download, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(2 * 60_000) });
  if (!resp.ok) throw new Error(`download failed (HTTP ${resp.status})`);
  const buf = await bytesCapped(resp, MAX_DOWNLOAD, 'the plugin download');

  if (entry.sha256) {
    const got = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    if (got !== String(entry.sha256).toLowerCase()) {
      throw new Error('checksum mismatch — refusing to install');
    }
  }

  fs.rmSync(staging, { recursive: true, force: true });
  try {
    await extractZip(buf, staging);
    const src = resolveBundleRoot(staging);
    if (!fs.existsSync(path.join(src, 'index.js'))) {
      throw new Error(`bundle has no index.js — not a valid ${what}`);
    }
    // Native/deep deps can't ship portably in the zip — install them for the
    // host platform, IN STAGING, so a failed npm never costs a working
    // install: an update keeps the old version, and only a fresh install is
    // put in place anyway (visible on the Plugins page, retried at boot).
    let depErr = null;
    if (needsDeps(src)) {
      try { await npmInstall(src); markDepsComplete(src); }
      catch (e) { depErr = e; }
    }
    // Swap into place last so a failure never leaves a half-written install.
    // The old install is RENAMED aside, not deleted: on Windows a loaded
    // native module (e.g. sharp's libvips DLL in the running process) makes
    // delete fail with EPERM, but rename succeeds. The .old dir is removed
    // here when possible, else by the boot sweep once nothing holds it.
    const hadOld = fs.existsSync(dest);
    if (depErr && hadOld) throw depErr;
    const old = path.join(dir, `.${id}.old-${Date.now()}`);
    if (hadOld) fs.renameSync(dest, old);
    try {
      fs.renameSync(src !== staging ? src : staging, dest);
    } catch (e) {
      if (hadOld) { try { fs.renameSync(old, dest); } catch { /* leave .old for the boot sweep */ } }
      throw e;
    }
    if (hadOld) {
      try { fs.rmSync(old, { recursive: true, force: true }); }
      catch { /* locked (loaded DLL) — swept at next boot */ }
    }
    if (depErr) throw Object.assign(new Error(`installed, but dependency install failed: ${depErr?.message || depErr}`), { installed: true });
    return { id, version: entry.version || null };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// Remove an installed plugin's folder. Returns { removed }.
export async function uninstallPlugin(id, { dir = pluginsDir() } = {}) {
  return oneAtATime(dir, id, () => {
    const clean = safeId(id);
    const dest = path.join(dir, clean);
    // Renamed first: a folder with a loaded DLL can't be deleted on Windows, and
    // half a plugin must not be left. Copies an update put aside go too, or the
    // next start would take one for an update that was cut off and restore it.
    const drop = (p, n) => {
      const away = path.join(dir, `.${clean}.removed-${Date.now()}${n}`);
      // (The plugin itself stays whole when that fails; the caller is told.)
      try { fs.renameSync(p, away); } catch (e) { if (p === dest) throw e; fs.rmSync(p, { recursive: true, force: true }); return; }
      try { fs.rmSync(away, { recursive: true, force: true }); } catch { /* in use: the next start removes it */ }
    };
    const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    const same = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
    names.filter((n) => same(n).startsWith(same(`.${clean}.old-`)) && /^\d+$/.test(n.slice(clean.length + 6))).forEach((n, i) => drop(path.join(dir, n), i + 1));
    if (!fs.existsSync(dest)) return { removed: false };
    drop(dest, 0);
    return { removed: true };
  });
}

/// Install one download site into sources/<id>/, and remove one.
export async function installSource(entry, opts = {}) {
  return installPlugin(entry, { ...opts, dir: sourcesDir(), what: 'source' });
}
export function uninstallSource(id) {
  return uninstallPlugin(id, { dir: sourcesDir() });
}
