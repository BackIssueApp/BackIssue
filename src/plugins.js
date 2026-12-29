// Plugin registry + loader.
//
// The app is distributed with a set of built-in capabilities (currently the
// usenet download source). Additional capabilities can be dropped in as external
// plugins under plugins/<name>/index.js — used to keep private, non-distributable
// features (e.g. a private catalog/reader source) out of the public tree. A plugin's
// default export is `register(api)`, called with the same API the built-ins use.
//
// The plugins/ directory is OPTIONAL. Its absence is the normal state for the
// public distribution; the app runs fully without any external plugin.
import fs from 'node:fs';
import { defineSource } from './sourcekit/define.js';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import config from './config.js';
import { SERIES_TYPES, SELF_DESCRIBED_TYPES, SEARCH_MATCHERS } from './db.js';
import { registerMetadataProvider, registeredProviders, registeredBlocks } from './metadata.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS_DIR = process.env.PLUGINS_DIR || path.join(root, 'plugins');
// Download sites live in sources/, kept together in their own repository
// rather than one plugin each: a few dozen of them would bury the plugins
// page, and they share the same toolkit and release cadence. A site whose code
// must live elsewhere is still a plugin under plugins/.
const SOURCES_DIR = process.env.SOURCES_DIR || path.join(root, 'sources');

// Let plugins that live OUTSIDE the app tree (e.g. Docker's
// PLUGINS_DIR=/data/plugins) reach core. Plugins reach it two ways, both of
// which assume the plugin sits at <appRoot>/plugins/<name> — so `../..` is the
// app root:
//   • relative imports:   import config from '../../src/config.js'
//   • bare shared deps:    import Database from 'better-sqlite3'
// When PLUGINS_DIR is elsewhere, `../..` points at the plugins dir's parent
// (/data), not /app. Recreate the app root there by symlinking the app's src/
// and node_modules/ beside the plugins dir. No-op in dev, where the plugins dir
// already sits under the app root and both are present.
function linkCoreModules(dir) {
  const parent = path.dirname(dir); // '../..' from a plugin resolves here
  for (const item of ['src', 'node_modules']) {
    try {
      const target = path.join(root, item);
      const link = path.join(parent, item);
      if (!fs.existsSync(target) || fs.existsSync(link)) continue;
      fs.symlinkSync(target, link, 'junction'); // junction on Windows; plain symlink on posix
      console.log(`Linked ${item} beside ${dir} for plugin resolution`);
    } catch (e) { console.warn(`plugin resolution link (${item}) failed:`, e?.message || e); }
  }
}

// A plugin's OWN dependencies (its package.json "dependencies") aren't in the
// app's node_modules and aren't shipped in the source-only catalog bundle, so
// install them into the plugin folder once. Prebuilt-binary deps (sharp,
// better-sqlite3) install without a compiler, so this works on the slim image.
// Best-effort: a failure is logged and the plugin still loads (a dep it needs
// will surface its own clear error). A marker file written only after npm
// succeeds tells a complete install from one an interrupted or failed npm left
// half-written, which is retried on the next boot; the install is time-boxed
// so an unreachable registry cannot hold boot forever.
const DEPS_MARKER = '.backissue-deps-ok';
const DEPS_TIMEOUT_MS = 5 * 60 * 1000;
export function markDepsComplete(pluginDir) {
  try { fs.writeFileSync(path.join(pluginDir, 'node_modules', DEPS_MARKER), new Date().toISOString()); }
  catch { /* no node_modules: nothing was installed */ }
}
// Installed before the marker existed: every declared dependency resolves.
function depsPresent(pluginDir, deps) {
  // npm writes its own list last. Without it, or with a package from it
  // missing, the install was cut off however complete the top level looks.
  let done;
  try { done = JSON.parse(fs.readFileSync(path.join(pluginDir, 'node_modules', '.package-lock.json'), 'utf8')).packages; } catch { return false; }
  if (!done) return false;
  return Object.keys(deps).every((d) => fs.existsSync(path.join(pluginDir, 'node_modules', d, 'package.json')))
    && Object.entries(done).every(([p, info]) => info?.optional || info?.link || fs.existsSync(path.join(pluginDir, p, 'package.json')));
}
export function ensurePluginDeps(dir, name, spawn = spawnSync) {
  try {
    const pdir = path.join(dir, name);
    const pkgPath = path.join(pdir, 'package.json');
    if (!fs.existsSync(pkgPath)) return;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (!pkg.dependencies || !Object.keys(pkg.dependencies).length) return;
    if (fs.existsSync(path.join(pdir, 'node_modules', DEPS_MARKER))) return; // already installed
    if (depsPresent(pdir, pkg.dependencies)) { markDepsComplete(pdir); return; }
    console.log(`Installing dependencies for plugin "${name}"…`);
    const r = spawn('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'],
      { cwd: pdir, stdio: 'inherit', shell: process.platform === 'win32', timeout: DEPS_TIMEOUT_MS, killSignal: 'SIGKILL' });
    if (r.status === 0) markDepsComplete(pdir);
    else if (r.error?.code === 'ETIMEDOUT' || r.signal) console.warn(`plugin "${name}": dependency install did not finish within ${DEPS_TIMEOUT_MS / 60000} min (registry unreachable?), retrying next start`);
    else console.warn(`plugin "${name}": dependency install exited ${r.status}${r.error ? ` (${r.error.message})` : ''}, retrying next start`);
  } catch (e) { console.warn(`plugin "${name}" dependency install failed:`, e?.message || e); }
}

const sources = [];
const sourceCards = []; // settings cards of defineSource() sources — see registeredSourceCards
const settings = [];   // { key: spec } objects, merged into SETTING_FIELDS
const startups = [];   // async ({ db, config }) => optional handle; run once at boot
const routes = [];     // { method, path, handler } express routes
const jobs = [];       // { id, label, run, scheduleKey, defaultHours } schedulable jobs
const clientAssets = []; // { name, js?, css? } — front-end files served + injected
const permissions = []; // { key, label, description, tier, plugin } — role-assignable perms
const authProviders = []; // { id, label, loginPath } — external login (SSO/OIDC) buttons
const credentialProviders = []; // async (username, password) => identity | null — external password backends
const notifiers = []; // async (event, opts) => void — outbound notification channels (fired per notify())
const indexerProviders = []; // { id, isActive(config), indexers(config, protocol) } — supply indexers to the usenet/torrent sources
const importHandlers = []; // { id, label, scan(ctx), import(candidate, ctx) } — non-comic file types in the Import tool
const libraryScanners = []; // { type, scan({libraryId}) } — plugin-owned library types index on the same scan actions
const bookMetadataSources = []; // { id, priority, makeClient(config) } — ebook metadata sources, preferred before the hosted fallback
const remoteMediaSources = []; // { id, mediaType, label, listPage, materialize?, openStream?, cover?, chapters? } — file-less remote media catalogs (ebooks, audiobooks, …) for on-demand libraries
const collectionFilters = []; // { id, resolve(selection, ctx) -> number[] } — resolve a Library facet selection to matching series ids (narrows /api/collection)
const mediaHandlers = []; // { type, exts, file({ path, files, libraryId, hint, source, log }) -> { issueId, seriesId } } — files a downloaded book/audiobook into a plugin library
const mediaListeners = []; // (event) => void — told when a media download lands or fails ({ event:'imported'|'failed', type, ref, … })
// UI translations plugins contribute: lang → namespace → { key: message }.
// Filled by api.registerMessages() and by plugins/<name>/locales/<lang>.json
// (keys land under the plugin's own name). Core inlines English plus the
// account's language into the served shell; see /api/i18n/plugins.
const messageCatalogs = {};
function mergeMessages(catalogs) {
  if (!catalogs || typeof catalogs !== 'object') return;
  for (const [lang, byNs] of Object.entries(catalogs)) {
    if (!byNs || typeof byNs !== 'object' || !/^[a-z]{2,3}(-[a-z0-9]{2,8}){0,2}$/i.test(lang)) continue;
    for (const [ns, messages] of Object.entries(byNs)) {
      if (ns === '_shared') { // namespaces shared with core (permissions, jobs, notifications, …)
        if (messages && typeof messages === 'object') mergeMessages({ [lang]: messages });
        continue;
      }
      if (!messages || typeof messages !== 'object' || Array.isArray(messages)) continue;
      const target = (messageCatalogs[lang] ??= {});
      target[ns] = { ...(target[ns] || {}), ...messages };
    }
  }
}
// plugins/<name>/locales/<lang>.json → { lang: { <name>: messages } }.
function loadPluginLocales(dir, name) {
  const ldir = path.join(dir, name, 'locales');
  let files = [];
  try { files = fs.readdirSync(ldir).filter((f) => f.endsWith('.json')); } catch { return; }
  for (const f of files) {
    const lang = f.replace(/\.json$/, '');
    try {
      const { _shared, ...own } = JSON.parse(fs.readFileSync(path.join(ldir, f), 'utf8'));
      // The plugin's own strings live under its name; _shared holds entries
      // for namespaces the core UI reads by key or by English text
      // (permissions, jobs, libraryTypes, notifications, plugins).
      mergeMessages({ [lang]: { [name]: own, ...(_shared && typeof _shared === 'object' ? _shared : {}) } });
    } catch (e) { console.warn(`plugin "${name}": could not read locales/${f}:`, e?.message || e); }
  }
}

// Per-plugin catalog for the management page: everything discovered on disk,
// loaded or not. name → { name, version, description, enabled, loaded, error, counts }.
const catalog = new Map();

function bump(kind) {
  const info = catalog.get(currentLoadingPlugin);
  if (info) info.counts[kind]++;
}

// The API surface handed to every register() function — built-in and external
// alike. A plugin uses only the hooks it needs.
export const pluginApi = {
  // A download source (find/fetch or find/grab). See src/sources/usenet.js.
  registerSource(source) {
    if (!source?.id) throw new Error('registerSource: a source needs an id');
    if (sources.some((s) => s.id === source.id)) {
      // This site is already installed. Say so once, so a redundant copy is
      // obvious rather than silently inert.
      if (currentLoadingPlugin) console.log(`Source "${source.id}" is already installed — the copy in ${currentLoadingPlugin} is ignored and can be removed.`);
      return;
    }
    sources.push(source);
    bump('sources');
  },
  // A download source from a short site description (src/sourcekit/define.js):
  // the toolkit supplies HTTP, Cloudflare, pacing, release scoring, archive
  // normalisation, page assembly, the settings card and a Test button; the
  // definition supplies search() and resolve(). Registers the source, its
  // settings fields and its settings card in one call. Returns the source.
  defineSource(def) {
    const source = defineSource(def);
    pluginApi.registerSource(source);
    pluginApi.registerSettings(source.settingsFields);
    if (!sourceCards.some((c) => c.id === source.id)) sourceCards.push({ ...source.card, plugin: currentLoadingPlugin });
    return source;
  },
  // Settings field specs (same shape as SETTING_FIELDS), merged so the plugin's
  // config keys survive validation and persist. e.g. { myKey: { type: 'bool' } }.
  registerSettings(fields) {
    if (fields && typeof fields === 'object') { settings.push(fields); bump('settings'); }
  },
  // A startup task run once after the DB and config are ready. May be async and
  // may return a handle the plugin keeps (e.g. a browser context).
  registerStartup(fn) {
    if (typeof fn === 'function') { startups.push(fn); bump('startups'); }
  },
  // A named permission this plugin's routes can require and admins can grant
  // to roles. tier decides which BUILT-IN roles get it ('viewer' | 'trusted' |
  // 'admin'); custom roles pick it from the catalog explicitly.
  registerPermission(perm) {
    if (!perm?.key || permissions.some((p) => p.key === perm.key)) return;
    permissions.push({
      key: String(perm.key),
      label: perm.label || String(perm.key),
      description: perm.description || '',
      tier: ['viewer', 'trusted', 'admin'].includes(perm.tier) ? perm.tier : 'trusted',
      plugin: currentLoadingPlugin,
    });
    bump('permissions');
  },
  // An Express route. handler is (req, res). Registered after core routes.
  // opts.access declares what the route needs: 'public', a role tier
  // ('viewer' | 'trusted' | 'admin'), or a permission key the plugin
  // registered via registerPermission. Default: GET → viewer, else trusted.
  registerRoute(method, routePath, handler, opts = {}) {
    if (typeof handler === 'function') {
      const m = String(method).toLowerCase();
      const access = (typeof opts.access === 'string' && opts.access)
        ? opts.access
        : (m === 'get' ? 'viewer' : 'trusted');
      // basicAuth: on a 401, advertise WWW-Authenticate so machine clients
      // (OPDS readers) know to send HTTP Basic. The browser SPA leaves this
      // off so it never triggers a native Basic dialog.
      routes.push({ method: m, path: routePath, handler, access, basicAuth: !!opts.basicAuth });
      bump('routes');
    }
  },
  // A schedulable background job. `run(ctx)` is async and receives
  // { db, startDownloads } — the live core DB connection and a kick for the
  // download queue — so a job can queue issues without importing core
  // internals. `scheduleKey` is the legacy '<x>Hours' config key whose
  // '<x>Cron'/'<x>Enabled' twins drive it on the Jobs page.
  registerJob(job) {
    if (job?.id && typeof job.run === 'function') { jobs.push(job); bump('jobs'); }
  },
  // UI strings for the plugin's own screens: { lang: { namespace: { key:
  // message } } }, read on the client with api.t('namespace.key'). The simpler
  // route is a locales/<lang>.json file per language next to index.js, which
  // core picks up by itself under the plugin's name as namespace.
  registerMessages(catalogs) { mergeMessages(catalogs); },
  // Front-end assets: js/css paths relative to the plugin's own directory. Core
  // serves them at /plugins/<name>/<path> and injects them into the page, where
  // the script wires its UI via window.BackIssue.
  registerClientAsset(asset) {
    if (asset && (asset.js || asset.css)) {
      clientAssets.push({ name: asset.name || currentLoadingPlugin, js: asset.js || null, css: asset.css || null });
      bump('assets');
    }
  },
  // An external login method (SSO/OIDC). The login page shows a "Sign in with
  // <label>" button that sends the browser to loginPath (a public plugin route
  // that starts the provider's flow). After the provider verifies the user, the
  // plugin's callback route calls req.app.locals.issueSession(...) to sign them
  // in. { id, label, loginPath, isEnabled?, getLabel? }. isEnabled() hides the
  // button until the provider is set up; getLabel() reads the label live, so
  // a renamed button needs no restart. Both are optional.
  registerAuthProvider(provider) {
    if (!provider?.id || !provider?.loginPath) return;
    if (authProviders.some((p) => p.id === provider.id)) return;
    authProviders.push({
      id: String(provider.id),
      label: provider.label || String(provider.id),
      loginPath: String(provider.loginPath),
      isEnabled: typeof provider.isEnabled === 'function' ? provider.isEnabled : null,
      getLabel: typeof provider.getLabel === 'function' ? provider.getLabel : null,
      plugin: currentLoadingPlugin,
    });
  },
  // A password backend for the standard login form. `fn(username, password)`
  // resolves to a VERIFIED identity ({ provider, subject, email?, name?,
  // defaultRole? }) or null (not this backend's user / bad credentials). Core
  // tries these only after local password auth fails, then issues the session.
  // Used for e.g. WHMCS or LDAP where the password is checked against a remote.
  registerCredentialProvider(fn) {
    if (typeof fn === 'function') credentialProviders.push(fn);
  },
  // Outbound notification channel: called (fire-and-forget) with every event
  // the in-app notification centre records — { type, category, level, title,
  // body, url, userId, seriesId }. The channel does its own filtering/transport.
  registerNotifier(fn) {
    if (typeof fn === 'function') { notifiers.push(fn); bump('notifiers'); }
  },
  // An indexer provider that supplies Newznab/Torznab feeds to the built-in
  // Usenet and Torrent sources (e.g. a Prowlarr plugin). The provider is:
  //   { id, isActive(config) => bool,
  //     indexers(config, protocol) => Promise<{ indexers:[{name,url,apiKey}], exclusive?:bool }> }
  // protocol is 'newznab' (usenet) or 'torznab' (torrent). When any active
  // provider returns exclusive:true, the manually-entered indexers are dropped
  // in favour of the provider's list.
  registerIndexerProvider(provider) {
    if (provider?.id && typeof provider.indexers === 'function') { indexerProviders.push(provider); bump('indexerProviders'); }
  },
  // A new library type ({ id, label, selfDescribed? }) beyond the built-ins
  // (comic/manga/magazine). Registration whitelists the id for setSeriesType
  // and adds a library filter lane (?filter=<id>). The plugin owns the type's
  // behavior — its parsing, sources, or issue generation; core only tracks and
  // filters. selfDescribed:true declares that series of this type carry their
  // own metadata on the series row (title/publisher/year/cover/description) and
  // list their local issue rows — core renders them from those columns and
  // keeps the ComicVine machinery (match sweep, unmatched lane) off them.
  registerLibraryType({ id, label, selfDescribed = false } = {}) {
    const clean = String(id || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!clean) throw new Error('registerLibraryType: a type needs an id');
    if (!SERIES_TYPES.includes(clean)) SERIES_TYPES.push(clean);
    if (selfDescribed) SELF_DESCRIBED_TYPES.add(clean);
    libraryTypes.push({ id: clean, label: label || clean, plugin: currentLoadingPlugin });
  },
  // An Import-tool handler for non-comic file types. The import scan calls
  // `scan({ db, config, roots, skip, log })` — the handler walks the roots for
  // its own files and returns candidates:
  //   { key, name, year?, publisher?, fileCount?, matchName?, matchYear?,
  //     matchImage?, confidence ('high'|'medium'|'low'|'none'), seriesType?,
  //     libraryId? }
  // `key` must be unique and stable (a file path); `skip` is the set of keys
  // whose review state core is keeping — return nothing for those. Confirmed
  // candidates come back through `import(candidate, { db, config, log })`,
  // which files the item into its library and catalogs it (throw = failed).
  registerImportHandler(handler) {
    if (!handler?.id || typeof handler.scan !== 'function' || typeof handler.import !== 'function') return;
    if (importHandlers.some((h) => h.id === handler.id)) return; // idempotent
    importHandlers.push({ ...handler, id: String(handler.id), plugin: currentLoadingPlugin });
    bump('importHandlers');
  },
  // A scanner for libraries of a plugin-owned type. Core calls
  // `scan({ libraryId })` (fire-and-forget) when a library of that type is
  // created or edited, and from the System "scan" tooling — so plugin
  // libraries index through the same user actions as comic ones.
  registerLibraryScanner({ type, scan } = {}) {
    const clean = String(type || '').toLowerCase();
    if (!clean || typeof scan !== 'function') return;
    if (libraryScanners.some((s) => s.type === clean)) return; // idempotent
    libraryScanners.push({ type: clean, scan, plugin: currentLoadingPlugin });
  },
  // A book-metadata source for the ebooks plugin's matching. `makeClient(config)`
  // returns a client with `available()` and `search(q, limit)` → results in the
  // hosted service's shape ({id,title,subtitle,authors[],description,publisher,
  // published_date,isbn_10,isbn_13,page_count,categories[],language,thumbnail}).
  // The ebooks plugin tries registered sources (by ascending `priority`, default
  // 100) BEFORE its built-in hosted fallback, so a lower number = preferred.
  // A comic metadata provider (where series and issue data comes from) that
  // the user can pick on Settings → Metadata. Contract in src/metadata.js.
  registerMetadataProvider(provider) {
    return registerMetadataProvider(provider, currentLoadingPlugin);
  },
  registerBookMetadataSource(source) {
    if (!source?.id || typeof source.makeClient !== 'function') return;
    if (bookMetadataSources.some((s) => s.id === source.id)) return; // idempotent
    bookMetadataSources.push({ priority: 100, ...source, id: String(source.id), plugin: currentLoadingPlugin });
  },
  // A Library faceted-filter resolver. `resolve(selection, ctx)` turns the opaque
  // facet selection the Filters modal produced into an array of matching series
  // ids; core ANDs those into /api/collection so the real grid is narrowed.
  // ctx = { db, userId, includeRestricted, library, type }. Return null to
  // apply no restriction (e.g. the selection is empty or not for this plugin);
  // [] matches nothing. When ctx.canExclude is set (cores that support it), a
  // resolver may instead return { excludeIds: [...] }: everything in scope
  // except those series — e.g. "unread" as the few books someone has started.
  registerCollectionFilter(filter) {
    if (!filter?.id || typeof filter.resolve !== 'function') return;
    if (collectionFilters.some((f) => f.id === filter.id)) return; // idempotent
    collectionFilters.push({ ...filter, id: String(filter.id), plugin: currentLoadingPlugin });
  },
  // Lets the Library search find series by something only the plugin stores,
  // such as an ISBN. `match(search)` gets the typed text and returns matching
  // series ids, which are added to what core finds by title, author and
  // publisher (library and permission scope still apply). It runs on every
  // search, so return [] at once for text it does not recognise.
  registerSearchMatcher(matcher) {
    if (!matcher?.id || typeof matcher.match !== 'function') return;
    if (SEARCH_MATCHERS.some((m) => m.id === matcher.id)) return; // idempotent
    SEARCH_MATCHERS.push({ ...matcher, id: String(matcher.id), plugin: currentLoadingPlugin });
  },
  // A file-less REMOTE media catalog for an on-demand library — ONE hook for
  // every media kind (ebooks, audiobooks, magazines, …). `mediaType` names the
  // kind; a consuming plugin fetches its sources with
  // registeredRemoteMediaSources(mediaType). `listPage(config, page)` returns
  // { items:[meta], page, totalPages, total } (a legacy `books` key is also
  // accepted). Each meta is { remote_id, title, author, …, coverUrl } — a
  // session-authed cover URL (the plugin's own proxy). A source provides at
  // least one way to fetch content:
  //   • materialize(config, remoteId, { libraryId, dbPath }) -> { path }
  //     — download the whole file, cached on first read (small files, e.g. EPUB).
  //   • openStream(config, remoteId, { range }) -> { status, headers, body }
  //     — range-stream large files on play (e.g. ~1GB m4b), credentials staying
  //     server-side.
  // Optional: cover(config, remoteId), chapters(config, remoteId). The source
  // knows its own config, so callers pass null. Adding a new media type needs a
  // new mediaType string — never a new hook.
  registerRemoteMediaSource(source) {
    if (!source?.id || !source?.mediaType || typeof source.listPage !== 'function') return;
    if (typeof source.materialize !== 'function' && typeof source.openStream !== 'function') return;
    if (remoteMediaSources.some((s) => s.id === source.id && s.mediaType === source.mediaType)) return; // idempotent per (id, type)
    remoteMediaSources.push({ ...source, id: String(source.id), mediaType: String(source.mediaType), plugin: currentLoadingPlugin });
  },
  // Where a DOWNLOADED book or audiobook goes. The download sources (usenet,
  // torrent, any site source declaring `types: ['ebook']` …) find and fetch a
  // release for a plugin library type; the plugin owning that type files the
  // result. `file({ path, files, libraryId, hint, source, log })` receives the
  // completed download (path = file or folder; files = the matching files in
  // it, by `exts`), the target library and the asker's hint ({ title, author,
  // year }) and returns { issueId, seriesId } once the item is catalogued.
  registerMediaHandler(handler) {
    if (!handler?.type || typeof handler.file !== 'function') return;
    const type = String(handler.type).toLowerCase();
    if (mediaHandlers.some((h) => h.type === type)) return; // idempotent
    mediaHandlers.push({ ...handler, type, exts: (handler.exts || []).map((e) => String(e).toLowerCase()), plugin: currentLoadingPlugin });
    bump('mediaHandlers');
  },
  // Hear about media downloads landing or failing: fn({ event: 'imported' |
  // 'failed', type, libraryId, ref, title, source, issueId?, seriesId?, error? }).
  // `ref` is whatever the asker passed to downloadMedia — how it recognises
  // its own downloads among everyone else's.
  onMediaDownload(fn) {
    if (typeof fn === 'function') mediaListeners.push(fn);
  },
  // Ask the download sources for a book or audiobook and file it into a
  // plugin library when it lands: { db, type, libraryId, title, author?, year?,
  // ref? } → { status: 'grabbed' | 'downloading' | 'imported' | 'no-match' |
  // 'no-sources', source?, release?, issueId? }. A deferred source (usenet,
  // torrent) hands the release to its client and the download monitor files
  // it later; an immediate one downloads in the background. Either way the
  // asker hears the outcome through onMediaDownload.
  async downloadMedia(opts) {
    const { queueMediaDownload } = await import('./mediadownload.js');
    return queueMediaDownload(opts);
  },
  // Back-compat alias — the original book-only hook (mediaType 'ebook').
  registerRemoteBookSource(source) {
    if (!source?.id || typeof source.listPage !== 'function' || typeof source.materialize !== 'function') return;
    if (remoteMediaSources.some((s) => s.id === source.id && s.mediaType === 'ebook')) return;
    remoteMediaSources.push({ ...source, id: String(source.id), mediaType: 'ebook', plugin: currentLoadingPlugin });
  },
};

// Library types added by plugins (beyond the built-ins) — for UI listings.
const libraryTypes = [];
export const pluginLibraryTypes = () => [...libraryTypes];

// The plugin currently running its register() — so registerClientAsset can stamp
// the owning plugin name without the plugin passing it explicitly.
let currentLoadingPlugin = null;

// Live views of what plugins (and built-ins) have registered.
export function registeredAuthProviders() { return authProviders; }
export function registeredCredentialProviders() { return credentialProviders; }
export function registeredSources() { return sources; }
export function registeredSourceCards() { return [...sourceCards]; }
export function registeredSettings() { return Object.assign({}, ...settings); }
export function registeredStartups() { return startups; }
export function registeredNotifiers() { return notifiers; }
export function registeredIndexerProviders() { return indexerProviders; }
export function registeredRoutes() { return routes; }
export function registeredJobs() { return jobs; }
export function registeredClientAssets() { return clientAssets; }
export function registeredMessages() { return messageCatalogs; }
export function _resetMessagesForTests() { for (const k of Object.keys(messageCatalogs)) delete messageCatalogs[k]; }
export function registeredPermissions() { return permissions; }
export function registeredImportHandlers() { return importHandlers; }
export function registeredLibraryScanners() { return libraryScanners; }
export function registeredBookMetadataSources() { return [...bookMetadataSources].sort((a, b) => a.priority - b.priority); }
export function registeredCollectionFilters() { return [...collectionFilters]; }
export function mediaHandlerFor(type) { return mediaHandlers.find((h) => h.type === String(type || '').toLowerCase()) || null; }
export function registeredMediaListeners() { return [...mediaListeners]; }
export function registeredRemoteMediaSources(mediaType) {
  return mediaType ? remoteMediaSources.filter((s) => s.mediaType === mediaType) : [...remoteMediaSources];
}
export function registeredRemoteBookSources() { return registeredRemoteMediaSources('ebook'); }
// Absolute path to the plugins directory (for serving plugin client files).
export function pluginsDir() { return PLUGINS_DIR; }

// Optional plugin metadata from plugins/<name>/package.json.
function readMeta(dir, name) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, name, 'package.json'), 'utf8'));
    return { version: pkg.version || null, description: pkg.description || null };
  } catch {
    return { version: null, description: null };
  }
}

// Everything a plugin can add itself to. One that fails halfway through its
// register() is taken out of all of them again: a plugin shown as failed must
// not have half its routes, jobs or listeners running.
function registrySnapshot() {
  const lists = [sources, sourceCards, settings, startups, routes, jobs, clientAssets, permissions, authProviders,
    credentialProviders, notifiers, indexerProviders, importHandlers, libraryScanners, bookMetadataSources, remoteMediaSources,
    collectionFilters, mediaHandlers, mediaListeners, libraryTypes, SERIES_TYPES, SEARCH_MATCHERS, registeredProviders, registeredBlocks];
  const before = lists.map((l) => l.length);
  const types = new Set(SELF_DESCRIBED_TYPES);
  const messages = structuredClone(messageCatalogs);
  return () => {
    for (const k of Object.keys(messageCatalogs)) delete messageCatalogs[k];
    Object.assign(messageCatalogs, messages);
    lists.forEach((l, i) => { l.length = before[i]; });
    for (const t of [...SELF_DESCRIBED_TYPES]) if (!types.has(t)) SELF_DESCRIBED_TYPES.delete(t);
  };
}

// Scan one directory for plugins/<name>/index.js and run each default export as
// register(api) — except names in `disabled`, which are cataloged but never
// imported. Not memoized — the caller controls invocation. A plugin that
// throws is logged, cataloged with its error, and skipped, never fatal.
// Returns the names loaded.
export async function loadPluginsFromDir(dir, api = pluginApi, disabled = [], kind = 'plugin') {
  const loaded = [];
  if (!dir || !fs.existsSync(dir)) return loaded;
  linkCoreModules(dir); // shared core deps resolvable from plugins outside the app tree
  // Sweep updater leftovers: replaced installs renamed aside (Windows can't
  // delete a dir whose native DLL the old process had loaded) and dead staging
  // dirs. At boot nothing holds them, so removal succeeds now.
  // An update that was cut off between its two renames left only the copy it
  // had put aside: that is the plugin, so it goes back.
  const aside = fs.readdirSync(dir).map((name) => ({ name, m: /^\.(.+)\.old-(\d+)$/.exec(name) }))
    .filter((x) => x.m).sort((a, b) => Number(b.m[2]) - Number(a.m[2]));
  for (const { name, m } of aside) {
    const home = path.join(dir, m[1]);
    if (fs.existsSync(home) || !fs.existsSync(path.join(dir, name, 'index.js'))) continue;
    try { fs.renameSync(path.join(dir, name), home); console.warn(`Plugin "${m[1]}": an interrupted update was undone, the previous version is back`); }
    catch (e) { console.warn(`Plugin "${m[1]}": could not restore the previous version from ${name}:`, e?.message || e); }
  }
  for (const name of fs.readdirSync(dir)) {
    const old = /^\.(.+)\.old-\d+$/.exec(name);
    if (old && !fs.existsSync(path.join(dir, old[1]))) continue; // the only copy left: never swept
    if (/^\..+\.(old-\d+|removed-\d+|installing)$/.test(name)) {
      try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); }
      catch { /* still held? next boot */ }
    }
  }
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const entry = path.join(dir, name, 'index.js');
    if (!fs.existsSync(entry)) continue;
    // A site that moved out of plugins/ and into sources/ leaves the old
    // plugin installed. Loading it would register nothing (the site is already
    // there) but its settings panel would still render beside the card the app
    // draws, putting two of every control on the page. So skip it entirely and
    // say it can be removed.
    const superseded = kind === 'plugin' && sources.some((src) => src.id === name);
    if (superseded) {
      catalog.set(name, {
        name, kind, ...readMeta(dir, name),
        enabled: false, loaded: false, superseded: true,
        error: null,
        counts: { sources: 0, settings: 0, startups: 0, routes: 0, jobs: 0, assets: 0, permissions: 0, notifiers: 0, indexerProviders: 0, importHandlers: 0, mediaHandlers: 0 },
      });
      console.log(`Plugin "${name}" is now a download site and is already installed as one — the plugin is not loaded and can be removed.`);
      continue;
    }
    if (!disabled.includes(name)) ensurePluginDeps(dir, name); // plugin's own deps (once)
    const info = {
      name,
      kind,
      ...readMeta(dir, name),
      enabled: !disabled.includes(name),
      loaded: false,
      error: null,
      counts: { sources: 0, settings: 0, startups: 0, routes: 0, jobs: 0, assets: 0, permissions: 0, notifiers: 0, indexerProviders: 0, importHandlers: 0, mediaHandlers: 0 },
    };
    catalog.set(name, info);
    if (!info.enabled) {
      console.log(`${kind === 'source' ? 'Source' : 'Plugin'} disabled (skipped): ${name}`);
      continue;
    }
    try {
      const mod = await import(pathToFileURL(entry).href);
      const register = mod.default || mod.register;
      if (typeof register !== 'function') {
        info.error = 'index.js has no default export function';
        console.warn(`plugin "${name}": ${info.error}`);
        continue;
      }
      currentLoadingPlugin = name;
      const undo = registrySnapshot();
      try { await register(api); }
      catch (e) { undo(); for (const k of Object.keys(info.counts)) info.counts[k] = 0; throw e; }
      finally { currentLoadingPlugin = null; }
      loadPluginLocales(dir, name);
      info.loaded = true;
      loaded.push(name);
      console.log(`Loaded ${kind}: ${name}`);
    } catch (e) {
      info.error = String(e?.message || e);
      console.warn(`plugin "${name}" failed to load:`, info.error);
    }
  }
  return loaded;
}

/// Changes made on disk since boot that only take effect at the next start:
/// name → { action: 'installed' | 'updated' | 'removed', version }. In memory
/// on purpose — a restart is exactly when it stops being true.
const pending = new Map();
export function markPluginPending(name, action, version = null) {
  pending.set(String(name), { action, version: version || null });
}
export function pendingPluginChanges() {
  return [...pending.entries()].map(([name, p]) => ({ name, ...p }));
}
export function clearPluginPending() { pending.clear(); } // test seam

/// What is on disk right now (name → version), independent of what this
/// process loaded at boot — an install or update lands here immediately.
export function installedOnDisk(dir = PLUGINS_DIR) {
  const out = new Map();
  if (!dir || !fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    if (!fs.existsSync(path.join(dir, name, 'index.js'))) continue;
    out.set(name, readMeta(dir, name).version);
  }
  return out;
}

/// The management page's view: every plugin found on disk, with load state and
/// what it registered. A plugin whose enabled flag differs from its loaded
/// state needs a restart to apply — so does one installed, updated or removed
/// since boot (this process still runs what it loaded at start). A plugin
/// installed since boot isn't in the catalog yet; it appears as a placeholder
/// so the page can show it waiting for the restart.
export function pluginCatalog() {
  const rows = [...catalog.values()].map((p) => {
    const pend = pending.get(p.name) || null;
    return {
      ...p,
      pending: pend?.action || null,
      pendingVersion: pend?.version || null,
      restartRequired: !!pend || (p.enabled !== p.loaded && !(p.enabled && p.error)),
    };
  });
  for (const [name, pend] of pending) {
    if (catalog.has(name) || pend.action === 'removed') continue;
    rows.push({
      name, version: pend.version, description: null, enabled: true, loaded: false, error: null,
      counts: { sources: 0, settings: 0, startups: 0, routes: 0, jobs: 0, assets: 0, permissions: 0, notifiers: 0, indexerProviders: 0, importHandlers: 0, mediaHandlers: 0 },
      pending: pend.action, pendingVersion: pend.version, restartRequired: true,
    });
  }
  return rows;
}

/// Flip a plugin's desired state in the catalog (persistence is the caller's
/// job — the loaded state only changes on restart).
export function setPluginEnabled(name, enabled) {
  const info = catalog.get(name);
  if (info) info.enabled = !!enabled;
  return info || null;
}

/// The disabled list as persisted in settings.json, read directly (the settings
/// MODULE imports this one so we can't import it back — but config.js is
/// cycle-free) from the data dir, where settings.json actually lives. This used
/// to read the app root, which equals the data dir in dev but not in Docker
/// (DATA_DIR=/data) — so disabling a plugin never survived a container restart.
export function disabledPluginNames() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'settings.json'), 'utf8'));
    return String(s.disabledPlugins || '').split(',').map((n) => n.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

let loadPromise = null;

// Discover and register external plugins from the configured PLUGINS_DIR.
// Idempotent — safe to await from multiple entry points (startup, queue).
export function loadPlugins() {
  if (!loadPromise) loadPromise = loadPluginsFromDir(PLUGINS_DIR, pluginApi, disabledPluginNames());
  return loadPromise;
}

/// The download sites installed in sources/. Loaded BEFORE plugins, so a site
/// that also exists as a plugin keeps the one from sources/ and the plugin's
/// duplicate registration is ignored (with a line in the log).
let sourcesPromise = null;
export function loadBundledSources() {
  if (!sourcesPromise) sourcesPromise = loadPluginsFromDir(SOURCES_DIR, pluginApi, disabledPluginNames(), 'source');
  return sourcesPromise;
}
export function sourcesDir() { return SOURCES_DIR; }
