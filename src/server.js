import express from 'express';
import compression from 'compression';
import path from 'node:path';
import crypto from 'node:crypto';
import fssync from 'node:fs';
import { fileURLToPath } from 'node:url';
import config from './config.js';
import { initCountWorker, workerGetRow, workerCall, workerDb } from './countWorker.js';
import { updateSearchIndex } from './searchIndex.js';
import { listSeries, listIssues, queueIssues, countByStatus, requeueFailed, clearFailed, listQueue, cancelQueued, cancelIssue, collectionSeries, collectionCounts, collectionPage, collectionJumpQuery, jumpOffsetFromRow, collectionBucketsQuery, bucketsFromRow, buildCollCountSql, collCountRowToResult, setSeriesPath, getSeriesById, defaultLibrary, setDefaultLibrary, reorderLibraries, getSeriesByCvId, getCvIssue, ensureCvIssueRow, clearIssuesForRedownload, listImportHistory, listFailedGrabs, listBlacklist, deleteBlacklistEntry, clearBlacklist, listWantedIssues, activePackGrabs, listCvIssues, setSeriesRestricted, isSeriesRestricted, setSeriesType, restrictedSeriesIds, isCvIssueRestricted, createLibrary, listLibraries, libraryFolders, updateLibrary, deleteLibrary, assignSeriesLibrary, setUserFollow, updateCvSeriesUser, updateCvIssueUser, resetCvSeriesUser, resetCvIssueUser, setMonitor, setIssueWants, clearIssuePicks, wantStates, MONITOR_STATES, SERIES_TYPES } from './db.js';
import { resolveSeriesDir, defaultRootedDir, parseRootFolders } from './paths.js';
import { planSeries, refileSeries, planLibrary, canRefile } from './refile.js';
import { seriesFolderFromPattern, fileStemFromPattern } from './naming.js';
import { normalizeNumber } from './matcher.js';
import { seriesDetail } from './copies.js';
import { fileIssueKeys, seriesNaming } from './cvmatch.js';
import { linkFilesToCv } from './cvmatch.js';
import { getLibraryFile, linkFileCvIssue, setFileIssueOverride, clearFileIssueOverride, issuesFeaturing, dbVersion } from './db.js';
import { testIndexer } from './newznab.js';
import { testClient } from './nzbclients.js';
import { testTorznabIndexer } from './torznab.js';
import { testTorrentClient } from './torrentclients.js';
import { pluginsDir, pluginCatalog, setPluginEnabled, markPluginPending, pendingPluginChanges, installedOnDisk, registeredRoutes, registeredPermissions, registeredAuthProviders, registeredCredentialProviders, pluginLibraryTypes, registeredLibraryScanners, registeredCollectionFilters } from './plugins.js';
import { fetchCatalog, installPlugin, uninstallPlugin } from './plugincatalog.js';
import { routeAccess, resultMemory, rootOf, withoutServerPaths } from './accessrules.js';
import { logInfo, logWarn } from './logstore.js';
import * as users from './users.js';
import * as lists from './lists.js';
import * as cbl from './cbl.js';
import * as notifications from './notifications.js';
import { createEventHub } from './events.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The UI is a built Svelte app — `npm run build` writes it to frontend/dist.
const publicDir = path.join(repoRoot, 'frontend', 'dist');
// App version for the UI (About) — read once from package.json. Dev/nightly
// images stamp BUILD_CHANNEL (+ short BUILD_SHA) at image build, so a rolling
// build identifies itself ("0.5.0-dev.a1b2c3d") instead of masquerading as the
// release it was cut from.
let APP_VERSION = '0.0.0';
try { APP_VERSION = JSON.parse(fssync.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version || APP_VERSION; } catch { /* dev */ }
if (process.env.BUILD_CHANNEL && process.env.BUILD_CHANNEL !== 'release') {
  const sha = String(process.env.BUILD_SHA || '').slice(0, 7);
  APP_VERSION += `-${process.env.BUILD_CHANNEL}${sha ? '.' + sha : ''}`;
}

export function createApp({ db, openApiBeforeSetup = false, runDownloads, prepareRedownload, runCvMatch, cvSearch, cvVolumeInfo, cvIssueInfo, arcSearch, arcIssues, cblResolve, cleanupSeriesFiles, runImportScan, runImport, importState, runTool, toolsState, runLibraryRefile, refileState, stats, listSources, listSourceCards, testSource, sourceCatalog, installSource: installSourceFn, uninstallSource: uninstallSourceFn, queueProgress, packProgress, activeMedia, cancelGrab, metadataProviders, testMetadataProvider, searchSources, manualGrabResult, grabSourcePack, searchPacks, grabPack, setAliases, pluginRoutes = [], pluginClientAssets = [], pluginMessages = {}, matchImportCandidate, confirmImportCandidate, skipImportCandidate, cvSetManual, addFromCv, scanSeriesFolder, deleteComic, refreshVolume, tagSeriesFiles, checkReleases, listJobs, clearJobs, listLogs, clearLogs, listSchedules, setScheduleCron, runScheduleNow, getSettings, saveSettings, requestRestart, supportPackage, supportSend, supportSendMobile, state }) {
  const startDownloads = (arg) => {
    if (!state.queue.running) {
      state.queue.running = true;
      Promise.resolve(runDownloads(arg))
        .catch((e) => { state.queue.error = String(e); })
        .finally(() => { state.queue.running = false; });
    }
  };
  const app = express();
  // Behind a reverse proxy (the intended deployment), trust it so req.ip is
  // the real client — makes per-client rate limiting and the Secure-cookie
  // decision correct. Off by default so a DIRECT deploy never trusts a
  // spoofed X-Forwarded-For. Set trustProxy to true / a hop count / a subnet.
  if (config.trustProxy) {
    try { app.set('trust proxy', config.trustProxy); }
    catch (e) { console.warn(`TRUST_PROXY "${config.trustProxy}" is not a hop count, address or subnet, so it is ignored (${e?.message || e})`); }
  }
  // JSON body cap. Express's 100kb default is too small for the KOReader
  // plugin's reading-event uploads (2,000 page turns ≈ 127kb), which would
  // then fail on every sync; 1mb bounds memory per request with room to spare.
  app.use(express.json({ limit: '1mb' }));

  // gzip responses — a 2,000-issue volume detail is ~1MB of JSON raw, ~10x
  // smaller compressed, which matters on WiFi tablets. SSE must stay
  // unbuffered, and reader/OPDS page images + downloads are already-compressed
  // bytes (compression's type filter skips those).
  app.use(compression({ filter: (req, res) => req.path !== '/api/events' && compression.filter(req, res) }));

  // Security headers on every response. The UI is a same-origin SPA that
  // loads only its own assets + inline plugin bootstrap, so a strict CSP is
  // safe and shuts down clickjacking + MIME sniffing across the admin surface.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // Images come from the R2/ComicVine mirror and the reader's own routes;
    // scripts/styles are self + the inline bootstrap (needs 'unsafe-inline').
    // blob: appears because in-browser readers (the EPUB shell) render book
    // sections into same-origin sandboxed blob: iframes, whose inherited CSP
    // must also allow the book's own blob:-served images/fonts/styles. blob:
    // URLs can only be minted by our own same-origin scripts, so this doesn't
    // widen where content can come FROM — scripts stay 'self' + inline, and
    // frame-ancestors 'none' still forbids anyone framing US.
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; img-src 'self' https: data: blob:; style-src 'self' 'unsafe-inline' blob:; "
      + "script-src 'self' 'unsafe-inline'; font-src 'self' data: blob:; frame-src 'self' blob:; "
      + "frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    next();
  });

  // Plugins can queue download rows themselves (db.js is importable) but the
  // worker kick is a closure — expose it so plugin route handlers can start
  // the queue via req.app.locals.startDownloads().
  app.locals.startDownloads = () => startDownloads();

  // ---- Users, sessions, and role-gated access -----------------------------
  // Roles: viewer < trusted < admin (src/users.js). The UI shell and assets
  // are public (the login page needs them); /api/* and /plugins/* require a
  // session cookie or HTTP Basic credentials verified against the users table.
  users.initUserTables(db);
  lists.initListTables(db);
  notifications.initNotificationTables(db);
  const firstAdmin = db.prepare("SELECT id FROM users WHERE role='admin' AND disabled=0 ORDER BY id LIMIT 1").get();
  if (firstAdmin) lists.adoptOwnerlessLists(db, firstAdmin.id);
  // Plugins (and core call sites) raise notifications through this — the
  // module owns persistence + webhook dispatch.
  app.locals.notify = (event) => notifications.notify(db, event);
  // One-time migration: the legacy single-account basic auth (Settings →
  // Server) becomes the first admin user, so existing installs keep their
  // credentials working — now against the users table.
  if (users.userCount(db) === 0 && config.authUser && config.authPass) {
    try {
      users.createUser(db, { username: config.authUser, password: config.authPass, role: 'admin' });
      console.log(`migrated legacy basic-auth credentials to admin user "${config.authUser}"`);
      // The plaintext password has no business staying in settings.json once
      // it lives (hashed) in the users table.
      if (typeof saveSettings === 'function') saveSettings({ authUser: '', authPass: '' });
    } catch (e) { console.warn('legacy auth migration failed:', e?.message || e); }
  }
  setInterval(() => { try { users.pruneSessions(db); } catch { /* next sweep */ } }, 6 * 3600 * 1000).unref();

  const COOKIE = 'bi_session';
  const NOBASIC = 'bi_nobasic'; // set on logout: "ignore my browser's cached Basic credentials"
  const readCookie = (req, name = COOKIE) => {
    const raw = String(req.headers.cookie || '');
    for (const part of raw.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return v.join('=');
    }
    return null;
  };
  const setSessionCookie = (req, res, token) => {
    const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https');
    res.setHeader('Set-Cookie', [
      `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${secure ? '; Secure' : ''}`,
      // an explicit sign-in re-enables Basic for this browser
      `${NOBASIC}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    ]);
  };
  const clearSessionCookie = (res) => {
    res.setHeader('Set-Cookie', [
      `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
      // Browsers cache Basic credentials (from the pre-user-system era) and
      // silently re-send them forever — without this marker, logging out
      // would instantly re-authenticate the browser via Basic.
      `${NOBASIC}=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=${365 * 86400}`,
    ]);
  };

  // Brute-force throttle key: source ip + claimed username. Applied to login,
  // register, AND failed Basic attempts — Basic hits the same password check.
  const authKey = (req, username) => `${req.ip || '?'}|${String(username || '').toLowerCase()}`;
  // Failed logins from one address, across all usernames, before it is locked.
  // Generous: behind a proxy without trustProxy every client shares one address.
  const IP_LOCK_AFTER = 30;
  const ipKeyOf = (req) => `address ${req.ip || '?'}`; // no user name can spell this one
  const signInFailed = (req, key) => {
    users.authFailed(key);
    users.authFailed(ipKeyOf(req), { after: IP_LOCK_AFTER, forgetAfterMs: 15 * 60_000 });
  };

  const resolveUser = async (req) => {
    const token = readCookie(req);
    if (token) {
      const u = users.sessionUser(db, token);
      if (u) return u;
    }
    // Personal API key (third-party clients): `X-Api-Key: bi_…` or
    // `Authorization: Bearer bi_…`. Resolves to the key's user, so the normal
    // role/permission checks below clamp exactly like an interactive session.
    // Browsers never attach these headers on their own, so no CSRF exposure.
    const hdr = String(req.headers.authorization || '');
    const apiKey = String(req.headers['x-api-key'] || (hdr.startsWith('Bearer ') ? hdr.slice(7) : '')).trim();
    if (apiKey) return users.apiKeyUser(db, apiKey);
    if (readCookie(req, NOBASIC) === '1') return null; // logged out: ignore cached Basic
    if (hdr.startsWith('Basic ')) {
      const [name, ...rest] = Buffer.from(hdr.slice(6), 'base64').toString().split(':');
      return resolveBasic(req, name, rest.join(':'));
    }
    return null;
  };

  // With password login off (SSO-only), only admins may still use a password,
  // the same as on the sign-in form. Others use an API key.
  const mayUsePassword = (u) => !config.passwordLoginDisabled || u.role === 'admin';
  const resolveBasic = async (req, name, secret) => {
    const key = authKey(req, name);
    if (users.authBlockedFor(key)) return null; // locked out → plain 401, no password check
    // A personal API key as the Basic password: for clients that only speak
    // Basic (OPDS readers), and the way in when password login is off. The
    // username must be the key owner's (or blank). Anything else falls
    // through to the password check (a password may start with bi_ too).
    if (secret.startsWith('bi_')) {
      const ku = users.apiKeyUser(db, secret);
      if (ku && (!name || name.toLowerCase() === String(ku.username).toLowerCase())) { users.authSucceeded(key); return ku; }
    }
    // A pair verified a moment ago needs no check, whatever else this address
    // is doing.
    const known = users.basicCached(db, name, secret);
    if (known && mayUsePassword(known)) { users.authSucceeded(key); return known; }
    const knownExternal = providerCached(name, secret);
    if (knownExternal) { users.authSucceeded(key); return knownExternal; }
    if (users.authBlockedFor(ipKeyOf(req))) return null;
    const LOCKED = {}, FULL = {};
    const local = await users.withPasswordSlot(async () => (
      // Others from this address may have failed while this one waited.
      users.authBlockedFor(key) || users.authBlockedFor(ipKeyOf(req)) ? LOCKED : users.verifyBasic(db, name, secret)
    ), LOCKED);
    if (local === LOCKED) return null;
    if (local && mayUsePassword(local)) { users.authSucceeded(key); return local; }
    // External credential backends (a WHMCS/LDAP plugin) verify Basic too, so
    // an OPDS reader signs in with the same account as on the web login form.
    const external = await users.withProviderSlot(async () => (
      users.authBlockedFor(key) || users.authBlockedFor(ipKeyOf(req)) ? LOCKED : providerCached(name, secret) || verifyBasicViaProviders(name, secret)
    ), FULL);
    if (external === LOCKED) return null;
    if (external === FULL) { if (!local) signInFailed(req, key); return null; } // a wrong password counts all the same
    if (external) { users.authSucceeded(key); return external; }
    if (!local) signInFailed(req, key);
    return null;
  };

  // A pair a backend verified is remembered for a few minutes, so the backend
  // isn't called on every request. Only the account id is kept: its role and
  // state are read fresh each time.
  const providerBasicCache = new Map(); // name+passwordHash -> { id, until }
  const providerKey = (username, password) =>
    `${String(username).toLowerCase()}:${crypto.createHash('sha256').update(String(password)).digest('hex')}`;
  const providerCached = (username, password) => {
    const ck = providerKey(username, password);
    const hit = providerBasicCache.get(ck);
    if (!hit) return null;
    const user = hit.until > Date.now() ? users.getUser(db, hit.id) : null;
    if (!user || user.disabled) { providerBasicCache.delete(ck); return null; }
    return user;
  };
  // A backend that does not answer must not hold a sign-in for ever.
  const answerOf = (provider, username, password) => {
    let timer;
    return Promise.race([
      provider(String(username || ''), String(password || '')),
      new Promise((resolve) => { timer = setTimeout(resolve, 20_000, null); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer));
  };
  const verifyBasicViaProviders = async (username, password) => {
    for (const provider of registeredCredentialProviders()) {
      let identity = null;
      try { identity = await answerOf(provider, username, password); }
      catch { /* the provider logs its own errors; treat as no match */ }
      if (identity && identity.subject) {
        // Matched this backend: provision/link the local account (same path as
        // the login form's issueSession, minus the session cookie).
        let user = null;
        try { user = users.resolveExternalUser(db, { defaultRole: 'viewer', ...identity }); }
        catch { user = null; }
        if (!user || user.disabled) return null;
        if (providerBasicCache.size >= 500) providerBasicCache.delete(providerBasicCache.keys().next().value);
        providerBasicCache.set(providerKey(username, password), { id: user.id, until: Date.now() + 5 * 60_000 });
        return user;
      }
    }
    return null;
  };

  // ---- permission catalog + per-request resolution -------------------------
  // Every gated action is a named permission (users.CORE_PERMISSIONS plus
  // whatever loaded plugins registered). Roles grant permission sets: the
  // built-ins by tier, custom roles by explicit list (see src/users.js).
  const permCatalog = new Map(
    [...users.CORE_PERMISSIONS, ...registeredPermissions()].map((p) => [p.key, p]),
  );
  // May this request see mature/restricted series? Drives content filtering on
  // every surface that lists or opens series/issues.
  // Sees mature/restricted content only if the role grants it AND the user has
  // not personally opted to hide it (a self-service preference layered on top of
  // the role gate — so an admin can browse SFW without giving up the permission).
  const canRestricted = (req) => users.roleGrants(db, req.user.role, 'library.restricted', permCatalog) && !req.user.hide_mature;
  // The notification categories whose BROADCASTS this user may see: each
  // category requires one of its mapped permissions (open mode sees all;
  // targeted rows always reach their user regardless).
  const notifCategories = (req) => {
    if (!req.user || req.user.id === 0) return Object.keys(notifications.CATEGORIES); // open mode
    return Object.keys(notifications.CATEGORIES).filter((c) =>
      (notifications.CATEGORY_VISIBILITY[c] || []).some((p) => users.roleGrants(db, req.user.role, p, permCatalog)));
  };
  // Permission required for a request. Specific rules first, then the default:
  // reads are library.view, mutations are library.manage. Downloads are
  // deliberately their own permission (policy: a role may queue downloads
  // without being able to reshape the library).
  const PERM_RULES = [
    [/^\/api\/settings/, 'settings.manage'], [/^\/api\/indexers/, 'settings.manage'],
    [/^\/api\/metadata\/providers/, 'settings.manage'],
    // A mobile app's diagnostics may come from any signed-in user (the
    // handler sends a lite package unless they are an admin); the full
    // support package carries settings (redacted) and logs — admin only.
    [/^\/api\/support\/mobile$/, 'library.view'],
    [/^\/api\/support/, 'settings.manage'],
    // Connection tests reach arbitrary hosts with credentials (SSRF + probing)
    // — admin only. Routes are named <thing>/test, so match /test at the end.
    [/\/test$/, 'settings.manage'],
    [/^\/api\/users/, 'users.manage'], [/^\/api\/roles/, 'users.manage'], [/^\/api\/permissions$/, 'users.manage'],
    [/^\/api\/plugins(?!\/client)/, 'plugins.manage'], [/^\/api\/restart$/, 'plugins.manage'],
    // Installing or removing a download site changes what the app runs, so it
    // sits at the same bar as plugins. Reading the list of sites does not.
    [/^\/api\/sources\/(catalog|install|uninstall)$/, 'plugins.manage'],
    [/^\/api\/jobs/, 'system.jobs'], [/^\/api\/schedules/, 'system.jobs'], [/^\/api\/tools/, 'system.jobs'],
    [/^\/api\/logs/, 'system.logs'],
    // Import, and the folder picker it uses (which lists server directories), are
    // library-management features — not something a read-only viewer should reach.
    [/^\/api\/import/, 'library.manage'],
    [/^\/api\/scan-folder/, 'library.manage'],
    // Library-wide reorganize is a maintenance tool (admin); naming preview is
    // part of settings.
    [/^\/api\/library\//, 'system.jobs'],
    [/^\/api\/naming\//, 'settings.manage'],
    // Reading lists + notifications are personal (each user manages their own;
    // ownership is enforced in the handlers) — any signed-in user, incl. writes.
    // Wanting a whole list can add series to the library — library management.
    [/^\/api\/lists\/\d+\/want$/, 'library.manage'],
    [/^\/api\/lists/, 'library.view'],
    [/^\/api\/notifications/, 'library.view'],
    // Personal follows likewise: each user curates their own pull list.
    [/^\/api\/collection\/\d+\/follow$/, 'library.view'],
    // Library-mutating writes (delete / scan / tag / metadata / identity) —
    // pinned explicitly so they can never drift off the manage permission if the
    // fall-through default ever changes. $-anchored, so GET browse of the
    // collection stays library.view and downloads still route via DOWNLOAD_RULES.
    [/^\/api\/collection\/\d+\/(delete|scan|refile|refresh|tag|cleanup|metadata|monitor|path|restricted|aliases|cv|type|library|assign-file)$/, 'library.manage'],
    [/^\/api\/collection\/add-cv$/, 'library.manage'],
    // Each bulk action asks for its own permission (BULK_PERMS).
    [/^\/api\/collection\/bulk$/, 'authed'],
    [/^\/api\/cv\/match$/, 'library.manage'],
    [/^\/api\/issue\/\d+\/metadata$/, 'library.manage'],
    // The Releases page is there for whoever downloads, and opening it checks.
    [/^\/api\/releases\/check$/, ['library.manage', 'downloads.grab']],
    [/^\/api\/(retry-failed|clear-failed)$/, 'library.manage'],
    // The whole download queue — the view AND its controls (pause/resume/clear/
    // cancel/retry) — is download-pipeline access. A read-only viewer shouldn't
    // see or steer what others are grabbing. Needs downloads.grab, same as the
    // /queue view in the web UI.
    [/^\/api\/queue(\/|$)/, 'downloads.grab'],
    // Import/download history exposes the download source (e.g. which indexer or
    // client fetched each issue) — download-pipeline detail a read-only viewer
    // shouldn't see. Covers /api/history and /api/history/failed. The web UI
    // already gates its /history view behind the same permission.
    [/^\/api\/history/, 'downloads.grab'],
    // The failed-release blacklist — viewing it and clearing entries (which lets
    // a release be auto-grabbed again) is download-pipeline management.
    [/^\/api\/blacklist(\/|$)/, 'downloads.grab'],
  ];
  const DOWNLOAD_RULES = [
    /^\/api\/collection\/\d+\/(download|redownload|wanted)$/, // picking an issue = asking for it, same as Download
    /^\/api\/redownload$/,
    /^\/api\/download$/,                  // bulk download-by-issue-id
    /^\/api\/wanted\/download-all$/,
    /^\/api\/releases\/download$/,
    /^\/api\/queue\/cancel\//,
    /^\/api\/queue\/retry\//,
    /^\/api\/grabs\/\d+\/cancel$/,
    /^\/api\/search(\/grab)?$/,          // multi-source manual search + grab
    /^\/api\/usenet\/(search|grab)$/,
    /^\/api\/torrent\/(search|grab-pack)$/,
    /^\/api\/packs\/(search|grab)$/,
  ];
  // Plugin routes declare access as a tier name or a registered permission
  // key; tiers map onto the core permission of the same weight.
  const TIER_PERMS = { viewer: 'library.view', trusted: 'library.manage', admin: 'plugins.manage' };
  // Express routes ignore case and a trailing slash (/API/users/ reaches the
  // /api/users handler), so every access decision reads the path the same
  // way: lowercased, trailing slashes dropped. Matching the raw path let
  // /API/... skip sign-in and /x/ skip a /x$ permission rule.
  const accessPath = (req) => req.path.toLowerCase().replace(/\/+$/, '') || '/';
  let routeTable = null;
  const pluginAccess = (req) => (routeTable ??= routeAccess([...registeredRoutes(), ...pluginRoutes]))(req.method, accessPath(req));
  const requiredPermission = (req) => {
    const p = accessPath(req);
    if (p.startsWith('/api/auth/')) return 'authed'; // self-service: logout, password — any signed-in user
    // Creating, editing or deleting a library decides which folders on disk
    // the app scans and files into, so it sits with settings (admin), not
    // with library management. Viewing the list stays library.view.
    // Every library write (create, edit, delete, reorder, default) is admin
    // configuration, whatever the path below /api/libraries.
    if (/^\/api\/libraries(\/|$)/.test(p) && req.method !== 'GET') return 'settings.manage';
    for (const [re, perm] of PERM_RULES) if (re.test(p)) return perm;
    const plug = pluginAccess(req);
    if (plug) return plug === 'public' ? 'public' : (TIER_PERMS[plug] || plug);
    if (req.method === 'GET') return 'library.view';
    return DOWNLOAD_RULES.some((re) => re.test(p)) ? 'downloads.grab' : 'library.manage';
  };

  // CSRF defense for HTTP Basic: browsers auto-attach cached Basic credentials
  // to cross-site requests, so a state-changing POST could ride them. Session
  // cookies are SameSite=Lax (already safe). A non-browser tool sends Basic
  // with NO Origin header; a cross-site browser attack sends Basic WITH a
  // foreign Origin. So: reject an unsafe Basic-authed request whose Origin (or
  // Referer) is present and cross-origin. Same-origin and header-less pass.
  const SAFE_METHOD = /^(GET|HEAD|OPTIONS)$/;
  const basicCsrfBlocked = (req) => {
    if (SAFE_METHOD.test(req.method)) return false;
    if (!String(req.headers.authorization || '').startsWith('Basic ')) return false;
    const origin = req.headers.origin || req.headers.referer;
    if (!origin) return false; // scripts/tools: no Origin → allow
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    try { return new URL(origin).host !== host; } catch { return true; } // unreadable → refuse
  };
  // SameSite=Lax keeps the session cookie from other sites, but not from another
  // subdomain of this one. The browser states where a request came from; a
  // proxy that rewrites the host name can't confuse that.
  // Without HTTPS browsers leave that out; then the Origin decides, where it is
  // clearly another host under the same domain.
  const fromSibling = (req) => {
    const site = req.headers['sec-fetch-site'];
    if (site) return /^(same-site|cross-site)$/.test(String(site));
    try {
      const from = new URL(req.headers.origin || req.headers.referer).hostname;
      const here = new URL(`http://${req.headers['x-forwarded-host'] || req.headers.host}`).hostname;
      const parent = (h) => (/^[\d.]+$|:/.test(h) ? null : h.split('.').slice(-2).join('.'));
      return from !== here && from.includes('.') && parent(from) !== null && parent(from) === parent(here);
    } catch { return false; } // none given, or not readable
  };
  const cookieCsrfBlocked = (req) => !SAFE_METHOD.test(req.method) && fromSibling(req)
    && !!readCookie(req) && !req.headers['x-api-key'] && !req.headers.authorization;

  // Routes that opted into a Basic challenge (machine catalogs like OPDS). On a
  // 401 for one of these we advertise WWW-Authenticate: Basic so external
  // clients send credentials; core/SPA routes stay silent so the browser never
  // gets a native Basic popup. Each opted-in path is reduced to its prefix
  // before the first :param, then matched by segment boundary.
  const basicChallengePrefixes = pluginRoutes
    .filter((r) => r.basicAuth)
    .map((r) => String(r.path).split('/:')[0].replace(/\/+$/, ''));
  const wantsBasicChallenge = (req) => basicChallengePrefixes.some(
    (p) => p && (accessPath(req) === p.toLowerCase() || accessPath(req).startsWith(p.toLowerCase() + '/')),
  );

  // Unauthenticated liveness probe (Docker/Unraid HEALTHCHECK, uptime monitors).
  // Registered before the auth guard and the SPA catch-all so it always answers.
  app.get('/healthz', (req, res) => res.json({ ok: true }));

  const libraryRoots = () => [...new Set([
    ...listLibraries(db).flatMap((l) => libraryFolders(l.root_folder)),
    ...parseRootFolders(config.rootFolders),
  ])];

  // Does a change name a series or issue of a restricted series, in its address
  // or in its body, whichever route it is for?
  const touchesRestricted = (path, body) => {
    const b = body && typeof body === 'object' ? body : {};
    const nums = (...v) => v.flat().map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const row = (id) => db.prepare('SELECT series_id FROM issues WHERE id=?').get(id)?.series_id;
    // Read as the handler will read it: "%31" and "0x1" are 1 as well.
    const at = (re) => { try { return nums(decodeURIComponent(re.exec(path)?.[1] ?? '')); } catch { return []; } };
    const series = nums(b.seriesId ?? [], b.seriesIds ?? []);
    for (const cv of nums(b.comicvineId ?? [], b.cvId ?? [])) series.push(...nums(getSeriesByCvId(db, cv)?.id ?? []));
    const cvIssues = nums(b.cvIssueId ?? [], b.cvIssueIds ?? [], at(/^\/api\/issue\/([^/]+)\//i));
    const issues = nums(b.issueId ?? [], b.issueIds ?? [], at(/^\/api\/queue\/(?:cancel|retry)\/([^/]+)\/?$/i));
    for (const id of at(/^\/api\/grabs\/([^/]+)\/cancel\/?$/i)) {
      const g = db.prepare('SELECT series_id, issue_id FROM grabs WHERE id=?').get(id);
      series.push(...nums(g?.series_id ?? [])); issues.push(...nums(g?.issue_id ?? []));
    }
    series.push(...nums(issues.map((id) => row(id) ?? [])));
    return series.some((id) => isSeriesRestricted(db, id)) || cvIssues.some((id) => isCvIssueRestricted(db, id));
  };

  const anyUsers = db.prepare('SELECT EXISTS(SELECT 1 FROM users) e');
  app.use(async (req, res, next) => {
    // This middleware is async (external credential backends verify Basic
    // asynchronously), so a thrown error becomes a rejected promise Express 4
    // won't catch — wrap the body and hand any error to next() ourselves.
    try {
    // The SPA shell, its assets, and auth endpoints are public — everything
    // under /api and /plugins requires an authenticated user.
    const path = accessPath(req);
    // A plugin's own route needs what it declared, wherever it lives.
    if (!/^\/(api|plugins)(\/|$)/.test(path) && !pluginAccess(req)) return next();
    if (/^\/api\/auth\/(login|register|me|providers)$/.test(path)) return next();
    if (basicCsrfBlocked(req)) return res.status(403).json({ error: 'cross-origin request refused' });
    // Resolve the route's required access BEFORE authenticating: a route
    // explicitly marked public (e.g. an SSO plugin's login/callback) needs no
    // session — the browser reaches it while signed out.
    const need = requiredPermission(req);
    if (need === 'public') return next();
    if (cookieCsrfBlocked(req)) return res.status(403).json({ error: 'cross-origin request refused' });
    // No accounts yet: the server is waiting for its admin. The web app shows
    // the create-account screen (only /api/auth/* above is reachable); every
    // other API and plugin request is refused, so a server exposed before
    // setup can't be driven through the API. openApiBeforeSetup restores the
    // old run-as-admin behaviour for test harnesses only; the server entry
    // point never sets it.
    if (!anyUsers.get().e) {
      if (openApiBeforeSetup) {
        req.user = { id: 0, username: 'local', role: 'admin' };
        return next();
      }
      return res.status(401).json({ error: 'create the first account to finish setting up BackIssue', setupRequired: true });
    }
    const user = await resolveUser(req);
    if (!user) {
      if (wantsBasicChallenge(req)) res.set('WWW-Authenticate', 'Basic realm="BackIssue"');
      return res.status(401).json({ error: 'authentication required' });
    }
    req.user = user;
    if (need !== 'authed' && ![].concat(need).some((p) => users.roleGrants(db, user.role, p, permCatalog))) {
      const first = [].concat(need)[0];
      const label = permCatalog.get(first)?.label || first;
      return res.status(403).json({ error: `your role doesn't include the permission: ${label}` });
    }
    // A series this account can't see can't be changed by it either.
    const target = /^\/api\/collection\/([^/]+)/.exec(path);
    if (!canRestricted(req)) {
      let id = NaN;
      try { id = target ? Number(decodeURIComponent(target[1])) : NaN; } catch { /* not a number */ }
      if (id && isSeriesRestricted(db, id)) return res.status(404).json({ error: 'not found' });
      if (!SAFE_METHOD.test(req.method) && touchesRestricted(path, req.body)) return res.status(404).json({ error: 'not found' });
    }
    // Where the library sits on the server is for those who manage it.
    if (/^\/api\/(collection|issues?|series|libraries|status|queue|history|blacklist)(\/|$)/.test(path) && !['library.manage', 'settings.manage'].some((p) => users.roleGrants(db, user.role, p, permCatalog))) {
      const send = res.json.bind(res);
      res.json = (body) => send(withoutServerPaths(body, [...libraryRoots(), config.downloadsDir, config.dataDir].filter(Boolean)));
    }
    next();
    } catch (err) { next(err); }
  });

  // ---- auth endpoints ----
  // /api/auth/me is public by design: it tells the UI whether to show the
  // login screen, the open-mode banner, or the app.
  // The client's can(perm) checks are driven by the resolved permission list
  // returned here ('*' = everything). UI hiding is courtesy; the middleware
  // above is the enforcement.
  const publicUser = (u) => u
    ? { id: u.id, username: u.username, role: u.role, permissions: users.rolePermissions(db, u.role, permCatalog), hideMature: !!u.hide_mature, lang: u.lang || null }
    : null;
  app.get('/api/auth/me', async (req, res) => {
    if (!anyUsers.get().e) {
      return res.json({ openMode: true, user: { id: 0, username: 'local', role: 'admin', permissions: ['*'] } });
    }
    const u = await resolveUser(req);
    res.json({
      openMode: false,
      registration: !!config.allowRegistration,
      user: publicUser(u),
    });
  });
  // Public: what the sign-in page should offer — external SSO buttons (from
  // auth-provider plugins) and whether the password form is enabled.
  app.get('/api/auth/providers', (req, res) => {
    res.json({
      providers: registeredAuthProviders()
        .filter((p) => { try { return p.isEnabled ? !!p.isEnabled() : true; } catch { return false; } })
        .map((p) => {
          let label = p.label;
          try { if (p.getLabel) label = String(p.getLabel() || '') || p.label; } catch { /* keep the static one */ }
          return { id: p.id, label, loginPath: p.loginPath };
        }),
      // The password form is also needed by credential backends (e.g. WHMCS),
      // so keep it visible whenever one is registered.
      passwordLogin: !config.passwordLoginDisabled || registeredCredentialProviders().length > 0,
      // A personal API key works as the HTTP Basic password (OPDS readers),
      // so clients can say so when passwords are off. Absent before 0.9.2.
      apiKeyBasic: true,
    });
  });
  // Sign in a user from an ALREADY-VERIFIED external identity. SSO/OIDC plugins
  // call this from their callback route AFTER validating the provider's token.
  // Returns the public user; throws { status } on a disabled account.
  app.locals.issueSession = (req, res, identity) => {
    const user = users.resolveExternalUser(db, identity);
    if (user.disabled) { const e = new Error('this account is disabled'); e.status = 403; throw e; }
    const token = users.createSession(db, user.id);
    setSessionCookie(req, res, token);
    return publicUser(user);
  };
  app.post('/api/auth/register', (req, res) => {
    const { username, password } = req.body || {};
    const first = users.userCount(db) === 0;
    // First account ever = the admin (setup); afterwards the admin toggle governs.
    if (!first && !config.allowRegistration) {
      return res.status(403).json({ error: 'registration is disabled — ask an admin for an account' });
    }
    const key = authKey(req, 'register');
    const wait = users.authBlockedFor(key);
    // New accounts from one address: ten, then one every few minutes.
    const madeKey = authKey(req, 'registered*');
    const made = first ? 0 : users.authBlockedFor(madeKey);
    if (wait || made) return res.status(429).json({ error: `too many attempts — try again in ${Math.max(wait, made)}s` });
    try {
      const u = users.createUser(db, { username, password, role: first ? 'admin' : 'viewer' });
      users.authSucceeded(key);
      if (!first) users.authFailed(madeKey, { after: 10, forgetAfterMs: 3600_000 });
      const token = users.createSession(db, u.id);
      setSessionCookie(req, res, token);
      res.json({ user: publicUser(u) });
    } catch (e) {
      users.authFailed(key); // hammering registration burns the same lock
      res.status(400).json({ error: String(e?.message || e) });
    }
  });
  app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body || {};
    const key = authKey(req, username);
    // A second, per-address bucket: the (address, username) one alone let one
    // address try any number of usernames a few times each.
    const waitNow = () => Math.max(users.authBlockedFor(key), users.authBlockedFor(ipKeyOf(req)));
    const wait = waitNow();
    if (wait) return res.status(429).json({ error: `too many attempts — try again in ${wait}s` });
    const BUSY = {};
    const u = await users.withPasswordSlot(() => (waitNow() ? BUSY : users.verifyCredentialsAsync(db, username, password)), BUSY);
    if (u === BUSY) return res.status(429).json({ error: `too many attempts — try again in ${waitNow() || 5}s` });
    if (u) {
      // Password login can be disabled (SSO-only), but admins keep a password
      // escape hatch so a broken IdP can't lock everyone out.
      if (config.passwordLoginDisabled && u.role !== 'admin') {
        return res.status(403).json({ error: 'password login is disabled — sign in with SSO' });
      }
      users.authSucceeded(key);
      const token = users.createSession(db, u.id);
      setSessionCookie(req, res, token);
      return res.json({ user: publicUser(u) });
    }
    // Local password failed — try external credential backends (e.g. WHMCS,
    // LDAP). Each verifies the password against its own system; the first to
    // return a VERIFIED identity signs the user in via the external-identity
    // link/provision path.
    const identity = await users.withProviderSlot(async () => {
      if (waitNow()) return BUSY;
      for (const provider of registeredCredentialProviders()) {
        try { const id = await answerOf(provider, username, password); if (id?.subject) return id; }
        catch { /* the provider logs its own errors; treat as no-match */ }
      }
      return null;
    }, BUSY);
    if (identity === BUSY && !waitNow()) signInFailed(req, key); // the queue is full: a wrong password counts all the same
    if (identity === BUSY) return res.status(429).json({ error: `too many attempts — try again in ${waitNow() || 5}s` });
    if (identity) {
      users.authSucceeded(key);
      try {
        return res.json({ user: app.locals.issueSession(req, res, { defaultRole: 'viewer', ...identity }) });
      } catch (e) {
        return res.status(e?.status || 403).json({ error: String(e?.message || e) });
      }
    }
    signInFailed(req, key);
    return res.status(401).json({ error: 'Wrong username or password.' });
  });
  app.post('/api/auth/logout', (req, res) => {
    users.destroySession(db, readCookie(req));
    clearSessionCookie(res);
    res.json({ ok: true });
  });
  app.post('/api/auth/password', async (req, res) => {
    if (!req.user || req.user.id === 0) return res.status(403).json({ error: 'sign in with a real account first' });
    // External-login accounts have no local password to change, and setting one
    // would defeat the provider's access control — say so plainly.
    if (users.hasExternalIdentity(db, req.user.id)) {
      return res.status(403).json({ error: 'this account signs in through an external service — its password is managed there' });
    }
    const { current, next: nextPw } = req.body || {};
    if (!await users.verifyCredentialsAsync(db, req.user.username, current)) {
      return res.status(400).json({ error: 'current password is wrong' });
    }
    try {
      users.setPassword(db, req.user.id, nextPw);
      users.clearBasicCache();
      const token = users.createSession(db, req.user.id); // keep THIS session alive
      setSessionCookie(req, res, token);
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  // The signed-in user's own profile (self-service — any authed user).
  app.get('/api/auth/profile', (req, res) => {
    if (!req.user || req.user.id === 0) {
      return res.json({ user: { username: req.user?.username || 'local', role: req.user?.role || 'admin', email: null, created_at: null, last_seen: null, providers: [] } });
    }
    res.json({ user: users.userProfile(db, req.user.id) });
  });
  app.post('/api/auth/email', (req, res) => {
    if (!req.user || req.user.id === 0) return res.status(403).json({ error: 'sign in with a real account first' });
    try { res.json({ email: users.updateEmail(db, req.user.id, (req.body || {}).email) }); }
    catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  // Personal "hide mature content" preference (self-service). Takes effect on the
  // next request via canRestricted; the Basic-auth cache clears so an OPDS/mobile
  // client sees the change without waiting out the cache.
  app.post('/api/auth/hide-mature', (req, res) => {
    if (!req.user || req.user.id === 0) return res.status(403).json({ error: 'sign in with a real account first' });
    const on = users.setHideMature(db, req.user.id, !!(req.body || {}).hide);
    users.clearBasicCache();
    providerBasicCache.clear(); // external-provider Basic users cache their row too
    res.json({ hideMature: on });
  });
  // Personal UI language (self-service). null/'' = follow the browser. The
  // web shell inlines it so the first paint is already translated; the mobile
  // apps read it from /api/auth/me.
  app.post('/api/auth/lang', (req, res) => {
    if (!req.user || req.user.id === 0) return res.status(403).json({ error: 'sign in with a real account first' });
    try {
      const lang = users.setLang(db, req.user.id, (req.body || {}).lang);
      users.clearBasicCache();
      res.json({ lang });
    } catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  app.post('/api/auth/logout-others', (req, res) => {
    if (!req.user || req.user.id === 0) return res.status(403).json({ error: 'sign in with a real account first' });
    res.json({ cleared: users.destroyOtherSessions(db, req.user.id, readCookie(req)) });
  });
  // ---- personal API key (self-service — any signed-in user) ----
  // One key per user, for third-party clients. Requests made with it act as
  // this user, permission-clamped by their role like any session. The raw key
  // is returned ONCE from POST; GET only ever shows the prefix.
  app.get('/api/auth/apikey', (req, res) => {
    if (!req.user || req.user.id === 0) return res.json({ key: null });
    res.json({ key: users.apiKeyInfo(db, req.user.id) });
  });
  app.post('/api/auth/apikey', (req, res) => {
    if (!req.user || req.user.id === 0) return res.status(403).json({ error: 'sign in with a real account first' });
    res.json({ key: users.createApiKey(db, req.user.id) });
  });
  app.delete('/api/auth/apikey', (req, res) => {
    if (!req.user || req.user.id === 0) return res.status(403).json({ error: 'sign in with a real account first' });
    res.json({ revoked: users.revokeApiKey(db, req.user.id) });
  });

  // ---- user administration (needs users.manage via PERM_RULES) ----
  // "Admin" for the can't-lock-yourself-out guards means anyone who can manage
  // users — the built-in admin OR a custom role granting users.manage — so a
  // custom admin-equivalent role counts toward the "≥1 must remain" invariant.
  const managesUsers = (role) => { try { return users.roleGrants(db, role, 'users.manage', permCatalog); } catch { return false; } };
  const activeManagers = () => users.listUsers(db).filter((u) => !u.disabled && managesUsers(u.role));

  app.get('/api/users', (req, res) => res.json({ users: users.listUsers(db) }));
  app.post('/api/users', (req, res) => {
    const { username, password, role } = req.body || {};
    try { res.json({ user: users.createUser(db, { username, password, role: role || 'viewer' }) }); }
    catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  app.patch('/api/users/:id', (req, res) => {
    const id = Number(req.params.id);
    const target = users.getUser(db, id);
    if (!target) return res.status(404).json({ error: 'no such user' });
    const { role, password } = req.body || {};
    const disabled = req.body?.disabled === undefined ? undefined : !!req.body.disabled;
    // Would this change strip the target's user-management ability?
    const losesManage = disabled === true || (role && !managesUsers(role));
    const managers = activeManagers();
    const lastManager = managers.length === 1 && managers[0].id === id && managesUsers(target.role);
    if (id === req.user.id && losesManage) {
      return res.status(400).json({ error: 'you cannot demote or disable your own account' });
    }
    if (lastManager && losesManage) {
      return res.status(400).json({ error: 'there must always be at least one active admin' });
    }
    try {
      // All or nothing: a refused password must not leave the new role behind.
      db.transaction(() => {
        if (role) users.setRole(db, id, role);
        if (disabled !== undefined) users.setDisabled(db, id, disabled);
        if (password) users.setPassword(db, id, password);
      })();
      users.clearBasicCache(); providerBasicCache.clear();
      res.json({ user: users.getUser(db, id) });
    } catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  app.delete('/api/users/:id', (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user.id) return res.status(400).json({ error: 'you cannot delete your own account' });
    const target = users.getUser(db, id);
    const managers = activeManagers();
    if (target && managesUsers(target.role) && managers.length === 1 && managers[0].id === id) {
      return res.status(400).json({ error: 'there must always be at least one active admin' });
    }
    // Together, so a deletion that fails leaves the account its lists.
    db.transaction(() => {
      if (target) lists.handOverLists(db, id, req.user.id);
      users.deleteUser(db, id);
    })();
    users.clearBasicCache();
    res.json({ ok: true });
  });

  // ---- roles & permissions (users.manage) ----
  // The catalog is everything grantable: core permissions plus what loaded
  // plugins registered. Grouped for the role editor's checkbox list.
  app.get('/api/permissions', (req, res) => {
    res.json({ permissions: [...permCatalog.values()] });
  });
  app.get('/api/roles', (req, res) => res.json({ roles: users.listRoles(db, permCatalog) }));
  app.post('/api/roles', (req, res) => {
    const { name, label, permissions } = req.body || {};
    try {
      users.createRole(db, { name, label, permissions }, permCatalog);
      res.json({ roles: users.listRoles(db, permCatalog) });
    } catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  app.patch('/api/roles/:name', (req, res) => {
    const { label, permissions } = req.body || {};
    try {
      users.updateRole(db, req.params.name, { label, permissions }, permCatalog);
      users.clearBasicCache(); // permission changes apply on the next request
      res.json({ roles: users.listRoles(db, permCatalog) });
    } catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  app.delete('/api/roles/:name', (req, res) => {
    try {
      users.deleteRole(db, req.params.name);
      res.json({ roles: users.listRoles(db, permCatalog) });
    } catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });

  // ---- notifications (per-user feed; broadcasts filtered to the categories
  // this user's permissions allow, targeted rows always their own) ----
  app.get('/api/notifications', (req, res) => {
    res.json(notifications.listNotifications(db, req.user.id, {
      limit: Number(req.query.limit) || 30, categories: notifCategories(req), includeRestricted: canRestricted(req),
    }));
  });
  app.post('/api/notifications/read', (req, res) => {
    const { ids, all } = req.body || {};
    res.json({ unread: notifications.markRead(db, req.user.id, { ids, all: !!all, categories: notifCategories(req), includeRestricted: canRestricted(req) }) });
  });

  // ---- reading lists (personal, per-user) ----
  const listErr = (res, e) => res.status(400).json({ error: String(e?.message || e) });
  app.get('/api/lists', (req, res) => res.json({ lists: lists.listLists(db, req.user.id) }));
  app.post('/api/lists', (req, res) => {
    try { res.json({ id: lists.createList(db, req.user.id, (req.body || {}).name) }); }
    catch (e) { listErr(res, e); }
  });
  // Registered ahead of /api/lists/:id so the literal path isn't read as an id.
  app.get('/api/lists/cbl-catalog', async (req, res) => {
    try { res.json({ files: await cbl.cblCatalog() }); } catch (e) { listErr(res, e); }
  });
  // Want a whole reading list: every issue on it becomes wanted — series already
  // in the library get picks, series that aren't are added unmonitored with
  // their issues picked (so nothing but the list's issues is fetched).
  app.post('/api/lists/:id/want', async (req, res) => {
    const l = lists.getList(db, req.user.id, Number(req.params.id), { includeRestricted: canRestricted(req) });
    if (!l) return res.status(404).json({ error: 'not found' });
    const reason = `list:${l.id}`;
    // Optional subset: the mobile "GET" on one missing issue wants exactly that
    // issue, not the whole list. Absent (or empty) body = every unowned item,
    // which is what "get all the gaps" has always meant.
    const requested = (req.body || {}).cvIssueIds;
    const only = Array.isArray(requested) && requested.length
      ? new Set(requested.map(Number).filter(Boolean))
      : null;
    const byVolume = new Map();
    for (const it of l.items) {
      if (!it.cv_series_id || !it.cv_issue_id || it.owned) continue;
      if (only && !only.has(it.cv_issue_id)) continue;
      if (!byVolume.has(it.cv_series_id)) byVolume.set(it.cv_series_id, { seriesId: it.series_id || null, ids: [] });
      byVolume.get(it.cv_series_id).ids.push(it.cv_issue_id);
    }
    let added = 0, picked = 0, failed = 0;
    for (const [cvVolumeId, v] of byVolume) {
      let sid = v.seriesId;
      if (sid == null) {
        try { const r = await addFromCv(cvVolumeId, { monitor: 'none' }); sid = r?.seriesId ?? null; if (sid != null) added++; }
        catch (e) { failed++; logWarn(`want list: could not add volume ${cvVolumeId}: ${e?.message || e}`, 'collection'); continue; }
      }
      if (sid == null) { failed++; continue; }
      picked += setIssueWants(db, sid, v.ids, true, { reason, userId: req.user.id }).changed;
    }
    res.json({ added, picked, failed, issues: [...byVolume.values()].reduce((n, v) => n + v.ids.length, 0) });
  });
  app.get('/api/lists/:id', (req, res) => {
    const l = lists.getList(db, req.user.id, Number(req.params.id), { includeRestricted: canRestricted(req) });
    if (!l) return res.status(404).json({ error: 'no such list' });
    res.json(l);
  });
  // Publish/unpublish a list for every user. Owner-only (setListPublic) AND
  // permission-gated: sharing puts a list in front of the whole install, so
  // it rides lists.share rather than being something any account can do.
  app.post('/api/lists/:id/public', (req, res) => {
    // Taking one's own list back is always allowed: it may have come from a
    // deleted account.
    if (req.body?.public && !users.roleGrants(db, req.user.role, 'lists.share', permCatalog)) {
      return res.status(403).json({ error: "your role doesn't include the permission: Share reading lists" });
    }
    try { res.json({ public: lists.setListPublic(db, req.user.id, Number(req.params.id), !!(req.body || {}).public) }); }
    catch (e) { listErr(res, e); }
  });
  app.patch('/api/lists/:id', (req, res) => {
    const { name, order } = req.body || {};
    try {
      if (name !== undefined) lists.renameList(db, req.user.id, Number(req.params.id), name);
      if (order !== undefined) lists.reorderList(db, req.user.id, Number(req.params.id), order);
      res.json({ ok: true });
    } catch (e) { listErr(res, e); }
  });
  app.delete('/api/lists/:id', (req, res) => {
    try { lists.deleteList(db, req.user.id, Number(req.params.id)); res.json({ ok: true }); }
    catch (e) { listErr(res, e); }
  });
  app.post('/api/lists/:id/items', (req, res) => {
    try { res.json({ added: lists.addItems(db, req.user.id, Number(req.params.id), (req.body || {}).cvIssueIds) }); }
    catch (e) { listErr(res, e); }
  });
  // Whole series at a time, for a run assembled out of volumes.
  app.post('/api/lists/:id/series', (req, res) => {
    try { res.json(lists.addSeries(db, req.user.id, Number(req.params.id), (req.body || {}).seriesIds)); }
    catch (e) { listErr(res, e); }
  });
  app.delete('/api/lists/:id/items/:cvIssueId', (req, res) => {
    try { lists.removeItem(db, req.user.id, Number(req.params.id), req.params.cvIssueId); res.json({ ok: true }); }
    catch (e) { listErr(res, e); }
  });
  // Story-arc search + import (official CV API — see arcCvClient in index.js).
  app.get('/api/cv/arcs', async (req, res) => {
    try { res.json({ arcs: await arcSearch(String(req.query.q || '')) }); }
    catch (e) { listErr(res, e); }
  });
  app.post('/api/lists/import-arc', async (req, res) => {
    try {
      const { arc, issues } = await arcIssues(Number((req.body || {}).arcId));
      if (!issues.length) return res.status(400).json({ error: 'that arc has no issues at the metadata source' });
      res.json({ id: lists.importArcAsList(db, req.user.id, arc, issues), issues: issues.length });
    } catch (e) { listErr(res, e); }
  });
  // CBL reading lists: a file the user uploads (raw XML body — lists run to
  // hundreds of KB, past the JSON cap), or one picked from the community
  // catalog. Both resolve books to ComicVine issues id-first, then import in
  // the file's own order. Books that can't be matched come back in the
  // response so the user sees exactly what was skipped.
  const importCbl = async (req, res, xml, source) => {
    const parsed = cbl.parseCbl(xml);
    if (!parsed.books.length) return res.status(400).json({ error: 'that list has no books in it' });
    const { issues, unmatched, truncated } = await cblResolve(parsed.books);
    if (!issues.length) return res.status(400).json({ error: 'none of the books could be matched at the metadata source' });
    const name = cbl.prettyCblName(parsed.name || source || 'Reading list');
    const id = lists.importCblAsList(db, req.user.id, name, issues, source);
    res.json({
      id, name, imported: issues.length, total: parsed.books.length, truncated,
      unmatched: unmatched.slice(0, 50).map((b) => ({ series: b.series, number: b.number, volume: b.volume, reason: b.reason || null })),
    });
  };
  app.post('/api/lists/import-cbl', express.text({ type: '*/*', limit: '4mb' }), async (req, res) => {
    try { await importCbl(req, res, req.body, null); } catch (e) { listErr(res, e); }
  });
  // Preview before importing: the file's books in reading order plus what
  // the library already owns. No import, no ComicVine calls.
  app.post('/api/lists/cbl-preview', express.text({ type: '*/*', limit: '4mb' }), async (req, res) => {
    try {
      const fromCatalog = !!req.body && typeof req.body === 'object';
      const p = fromCatalog ? String(req.body.path || '') : null;
      const xml = fromCatalog ? await cbl.fetchCatalogCbl(p) : req.body;
      const parsed = cbl.parseCbl(xml);
      if (!parsed.books.length) return res.status(400).json({ error: 'that list has no books in it' });
      res.json(lists.previewCbl(db, parsed, { name: cbl.prettyCblName(parsed.name || p || 'Reading list') }));
    } catch (e) { listErr(res, e); }
  });
  app.post('/api/lists/import-cbl-catalog', async (req, res) => {
    try {
      const p = String((req.body || {}).path || '');
      await importCbl(req, res, await cbl.fetchCatalogCbl(p), p);
    } catch (e) { listErr(res, e); }
  });
  // Vite emits content-hashed files under /assets — safe to cache forever. The
  // shell (index.html) stays no-cache so a new build is picked up on reload.
  // index:false — the shell is served by the injector below, never statically.
  app.use(express.static(publicDir, {
    etag: true,
    index: false,
    setHeaders: (res, filePath) => res.setHeader('Cache-Control',
      /[\\/]assets[\\/]/.test(filePath) ? 'public, max-age=31536000, immutable' : 'no-cache'),
  }));
  // Serve each plugin's client/ dir (only — never its server-side source) at
  // /plugins/<name>/client/…, and list the assets the client injects on boot.
  for (const name of new Set(pluginClientAssets.map((a) => a.name).filter(Boolean))) {
    app.use(`/plugins/${name}/client`, express.static(path.join(pluginsDir(), name, 'client'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
  }
  // Stamp a per-boot version so the client can cache-bust plugin assets: they're
  // served no-cache, but browsers still serve a dynamically-inserted <script>/<link>
  // from cache on a soft reload. A ?v that changes every restart (we restart on
  // every plugin change) forces a fresh fetch. Uses each file's mtime so an
  // unchanged asset keeps its URL across restarts (only changed files re-download).
  const stampedAssets = () => pluginClientAssets.map((a) => {
    const ver = ['js', 'css'].map((k) => {
      if (!a[k]) return '';
      try { return String(fssync.statSync(path.join(pluginsDir(), a.name, a[k])).mtimeMs | 0); } catch { return ''; }
    }).join('-');
    return { ...a, v: ver };
  });
  app.get('/api/plugins/client', (req, res) => res.json(stampedAssets()));

  // Plugin UI strings: English (the fallback) plus one requested language.
  // The shell inlines the same for the account's saved language; this route
  // covers a browser-detected language and sign-in without a reload.
  const messagesFor = (lang) => {
    const out = {};
    if (pluginMessages.en) out.en = pluginMessages.en;
    if (lang && lang !== 'en' && users.LANG_RE.test(lang) && pluginMessages[lang]) out[lang] = pluginMessages[lang];
    return out;
  };
  app.get('/api/i18n/plugins', (req, res) => res.json(messagesFor(String(req.query.lang || ''))));

  // The served shell embeds each plugin's <script>/<link> tags directly, so
  // plugin assets load in parallel with the app bundle — the sidebar's plugin
  // entries render with the rest of the menu, with no list fetch and no
  // client-side cache. A stub queues BackIssue.registerClient calls in case
  // a plugin script ever executes before the bundle. Injection is session-
  // gated: the login page's shell stays plugin-free (the asset files under
  // /plugins are authenticated anyway); a session that signs in without a
  // full reload falls back to the client-side loader.
  // index.html is re-read only when a rebuild changed it (one stat per load).
  let shellFile = null;
  async function shellHtml(req) {
    const file = path.join(publicDir, 'index.html');
    let st;
    try { st = fssync.statSync(file); } catch { return null; }
    if (!shellFile || shellFile.mtimeMs !== st.mtimeMs || shellFile.size !== st.size) {
      shellFile = { mtimeMs: st.mtimeMs, size: st.size, html: fssync.readFileSync(file, 'utf8') };
    }
    let html = shellFile.html;
    // Before the first account exists the page is the create-account screen:
    // no plugin assets (they would be refused anyway).
    const u = anyUsers.get().e ? await resolveUser(req) : null;
    const authed = !!u || (openApiBeforeSetup && !anyUsers.get().e);
    if (authed) {
      const tags = ['<script>window.BackIssue={_q:[],registerClient(fn){this._q.push(fn)}};window.__BI_PLUGINS_INLINE__=1;</script>'];
      // The account's saved UI language, so the bundle picks it before the
      // first render (validated against LANG_RE on write; safe to inline).
      if (u?.lang && users.LANG_RE.test(u.lang)) {
        tags.unshift(`<script>window.__BI_LANG__=${JSON.stringify(u.lang)};</script>`);
        html = html.replace('<html lang="en">', `<html lang="${u.lang}">`);
      }
      // Plugin UI strings for English and the saved language, so plugin
      // screens are translated on first paint too. JSON inside a script tag:
      // escape the one sequence that could close it early.
      const msgs = messagesFor(u?.lang || '');
      if (Object.keys(msgs).length) tags.unshift(`<script>window.__BI_PLUGIN_MESSAGES__=${JSON.stringify(msgs).replace(/</g, '\\u003c')};</script>`);
      for (const a of stampedAssets()) {
        const v = a.v ? `?v=${a.v}` : '';
        if (a.css) tags.push(`<link rel="stylesheet" href="/plugins/${a.name}/${a.css}${v}">`);
        if (a.js) tags.push(`<script defer src="/plugins/${a.name}/${a.js}${v}"></script>`);
      }
      html = html.replace('</head>', `${tags.join('\n')}\n</head>`);
    }
    return html;
  }

  // Plugin management: what's installed, what each registered, and per-plugin
  // enable/disable (persisted; a changed state applies on the next restart —
  // plugins register routes/jobs/sources at boot and can't be hot-unloaded).
  app.get('/api/plugins', (req, res) => {
    const plugins = pluginCatalog();
    res.json({ plugins, restartRequired: plugins.some((p) => p.restartRequired), pending: pendingPluginChanges() });
  });
  // Restart the app process (plugin toggles apply at boot). Under Docker the
  // restart policy revives the container; bare processes re-exec themselves.
  app.post('/api/restart', (req, res) => {
    if (typeof requestRestart !== 'function') return res.status(501).json({ error: 'restart not available' });
    res.json(requestRestart());
  });
  app.post('/api/plugins/:name/enabled', (req, res) => {
    const name = String(req.params.name);
    const enabled = !!(req.body || {}).enabled;
    if (!setPluginEnabled(name, enabled)) return res.status(404).json({ error: 'no such plugin' });
    const disabled = new Set(String(config.disabledPlugins || '').split(',').map((n) => n.trim()).filter(Boolean));
    if (enabled) disabled.delete(name); else disabled.add(name);
    saveSettings({ disabledPlugins: [...disabled].join(',') });
    const plugins = pluginCatalog();
    res.json({ plugins, restartRequired: plugins.some((p) => p.restartRequired), pending: pendingPluginChanges() });
  });

  // Plugin catalog: the installable first-party plugins offered by the remote
  // manifest, cross-referenced with what's on disk NOW (not what this process
  // loaded at boot) so a just-installed or just-updated plugin reads as such.
  app.get('/api/plugins/catalog', async (req, res) => {
    let available;
    try { available = await fetchCatalog(); }
    catch (e) { return res.status(502).json({ error: 'could not reach the plugin catalog: ' + String(e?.message || e) }); }
    const onDisk = installedOnDisk();
    const plugins = available.map((a) => {
      const has = onDisk.has(a.id);
      const ver = has ? onDisk.get(a.id) : null;
      return {
        id: a.id, name: a.name || a.id, description: a.description || '', version: a.version || null,
        installed: has,
        installedVersion: ver,
        updateAvailable: !!(has && a.version && ver && a.version !== ver),
      };
    });
    res.json({ plugins });
  });
  app.post('/api/plugins/install', async (req, res) => {
    const id = String((req.body || {}).id || '');
    let available;
    try { available = await fetchCatalog(); }
    catch { return res.status(502).json({ error: 'plugin catalog unreachable' }); }
    const entry = available.find((p) => p.id === id);
    if (!entry) return res.status(404).json({ error: 'plugin not found in the catalog' });
    const wasInstalled = installedOnDisk().has(entry.id);
    try {
      const r = await installPlugin(entry);
      markPluginPending(r.id, wasInstalled ? 'updated' : 'installed', r.version);
      res.json({ installed: r.id, version: r.version, updated: wasInstalled, restartRequired: true, pending: pendingPluginChanges() });
    } catch (e) {
      // In place, but its packages are missing: it shows on the page and the
      // next start tries them again.
      if (e?.installed) markPluginPending(entry.id, wasInstalled ? 'updated' : 'installed', entry.version);
      res.status(400).json({ error: 'install failed: ' + String(e?.message || e) });
    }
  });
  // Download sites: the same catalog → install → remove flow as plugins, into
  // sources/ instead of plugins/. Kept beside them so the two stay in step.
  app.get('/api/sources/catalog', async (req, res) => {
    if (!sourceCatalog) return res.json({ sources: [], error: 'not available' });
    try { res.json(await sourceCatalog()); }
    catch (e) { res.status(502).json({ error: 'could not reach the download-site catalog: ' + String(e?.message || e) }); }
  });
  app.post('/api/sources/install', async (req, res) => {
    if (!installSourceFn) return res.status(501).json({ error: 'installing sites is not available' });
    try { res.json(await installSourceFn(String((req.body || {}).id || ''))); }
    catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  app.post('/api/sources/uninstall', async (req, res) => {
    if (!uninstallSourceFn) return res.status(501).json({ error: 'removing sites is not available' });
    try { res.json(await uninstallSourceFn(String((req.body || {}).id || ''))); }
    catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });

  app.post('/api/plugins/uninstall', async (req, res) => {
    const id = String((req.body || {}).id || '');
    try {
      const r = await uninstallPlugin(id);
      if (r.removed) markPluginPending(id, 'removed');
      res.json({ removed: r.removed, restartRequired: true, pending: pendingPluginChanges() });
    } catch (e) {
      res.status(400).json({ error: String(e?.message || e) });
    }
  });

  // Paged: the catalog can hold hundreds of thousands of rows (?limit, max 500;
  // ?offset). An unbounded list froze the server and built a ~300 MB response.
  app.get('/api/series', (req, res) => {
    const limit = Math.min(500, Math.max(1, Number.parseInt(req.query.limit, 10) || 100));
    const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    res.json(listSeries(db, { search: req.query.search, includeRestricted: canRestricted(req), limit, offset }));
  });

  app.get('/api/series/:id/issues', (req, res) => {
    // Don't leak a restricted series' issue list to a role that can't see it.
    if (!canRestricted(req) && isSeriesRestricted(db, Number(req.params.id))) return res.json([]);
    res.json(listIssues(db, { seriesId: Number(req.params.id) }));
  });

  // The status ping's db-derived pieces are user-INDEPENDENT (per-user
  // visibility filters apply afterwards, cheaply) and were recomputed on every
  // ping AND every SSE signature tick — at 320k series / 400k issues that's the
  // second-heaviest read in the app, and a cold one gated the whole first paint
  // at refresh. Cache them briefly; sidebar badges tolerate seconds of staleness.
  let statusPiecesCache = { at: 0, data: null };
  const STATUS_PIECES_TTL_MS = 10_000;
  const statusPieces = () => {
    if (statusPiecesCache.data && Date.now() - statusPiecesCache.at < STATUS_PIECES_TTL_MS) return statusPiecesCache.data;
    const followedCount = db.prepare('SELECT COUNT(*) n FROM series WHERE followed=1').get().n;
    // Library types in use (same membership rule as the collection view) — the
    // sidebar shows one library entry per type once a second type appears.
    // IN-subquery instead of a correlated EXISTS: the file-owning set is
    // materialized once (~40k ids) rather than re-probed per series row, which
    // at 300k+ rows turned this from ~150ms into ~4ms per status ping.
    const libraryTypes = db.prepare(`SELECT COALESCE(NULLIF(type,''),'comic') t, COUNT(*) n FROM series s
      WHERE s.followed=1 OR s.id IN (SELECT series_id FROM library_files WHERE valid=1)
      GROUP BY t`).all().map((r) => ({ type: r.t, count: r.n }));
    const data = { counts: countByStatus(db), followedCount, libraryTypes, libraries: listLibraries(db) };
    statusPiecesCache = { at: Date.now(), data };
    return data;
  };
  app.get('/api/status', (req, res) => {
    const pieces = statusPieces();
    // A restricted library is invisible (name included) to roles without the
    // mature-content permission — same rule its member series already follow.
    const libs = pieces.libraries.filter((l) => !l.restricted || canRestricted(req));
    // Active pack grabs are queue rows too (0-day / per-series), so the sidebar
    // badge counts them alongside in-flight issues — same restricted filter the
    // queue list uses, so the badge matches what this user actually sees there.
    const rset = canRestricted(req) ? null : restrictedSeriesIds(db);
    const packsActive = activePackGrabs(db).filter((p) => !rset || p.series_id == null || !rset.has(p.series_id)).length;
    const mediaActive = activeMedia ? activeMedia().length : 0;
    res.json({ counts: pieces.counts, packsActive, mediaActive, followedCount: pieces.followedCount, libraryTypes: pieces.libraryTypes, libraries: libs, version: APP_VERSION, crawl: state.crawl, queue: state.queue, follow: state.follow || { running: false } });
    warmChipCounts(req, pieces.libraries); // fire-and-forget: pre-warm this user's chip counts on the worker
  });

  // Live updates: one SSE stream tells the UI which domains changed so it can
  // re-fetch just those endpoints — replaces its fixed polling loops. Each
  // signature mirrors what the matching GET endpoint serves.
  // A probe whose answer comes only from the database is re-run only when the
  // database has changed since its last run; otherwise the tick reuses it.
  const onDbChange = (fn) => {
    let seen = null, value;
    return () => {
      const v = dbVersion(db);
      if (v !== seen) { value = fn(); seen = v; }
      return value;
    };
  };
  const queueRows = onDbChange(() => ({ q: listQueue(db), p: activePackGrabs(db) }));
  const logsSig = onDbChange(() => {
    const l = listLogs({ level: 'all', category: 'all', limit: 1 });
    return { counts: l.counts, last: l.logs[0]?.ts };
  });
  const hub = createEventHub({
    // Cached pieces (≤10s stale): the signature ticks often, and an uncached
    // 400k-row GROUP BY per tick is real load at this catalog size.
    status: () => ({ c: statusPieces().counts, crawl: state.crawl, q: state.queue }),
    queue: () => ({
      // state.queue carries the in-flight download's page/pages — without it,
      // an immediate-source download never ticks the drawer.
      ...queueRows(), s: state.queue,
      live: queueProgress ? queueProgress() : null, pk: packProgress ? packProgress() : null,
      m: activeMedia ? activeMedia() : null,
    }),
    jobs: () => (listJobs ? listJobs() : null),
    schedules: () => (listSchedules ? listSchedules() : null),
    logs: () => (listLogs ? logsSig() : null),
    tools: () => (toolsState ? toolsState() : null),
    import: () => (importState ? importState() : null),
    cv: () => state.cv,
    scanFolder: () => state.scanFolder,
    tagFiles: () => state.tagFiles,
    releases: () => state.releases,
    notifications: () => notifications.notifyWatermark(db),
  });
  app.get('/api/events', hub.handler);

  // Download ComicVine issues of a collection series. We create a synthetic queue
  // row per CV issue and queue it; the worker resolves a download source on demand.
  app.post('/api/collection/:id/download', async (req, res) => {
    const seriesId = Number(req.params.id);
    const cvIssueIds = Array.isArray(req.body.cvIssueIds) ? req.body.cvIssueIds.map(Number) : [];
    const ids = [];
    db.transaction(() => { // "download all missing" can be hundreds of rows: one commit
      for (const cvid of cvIssueIds) {
        const ci = getCvIssue(db, cvid);
        if (!ci) continue;
        ids.push(ensureCvIssueRow(db, { seriesId, cvIssueId: cvid, number: ci.issue_number, title: ci.name }));
      }
    })();
    // A row can claim 'done' while its file is gone (deleted on disk, or an
    // earlier redownload that removed the file but failed to queue). The
    // queueIssues guard would silently skip those, stranding the issue as
    // undownloadable. Trust the disk: done + no file at file_path = stale.
    // (Checked concurrently and off the event loop: the library is often a
    // network mount.)
    const doneRows = ids.map((id) => ({ id, row: db.prepare('SELECT status, file_path FROM issues WHERE id=?').get(id) }))
      .filter(({ row }) => row && row.status === 'done');
    const present = await Promise.all(doneRows.map(({ row }) => (row.file_path
      ? fssync.promises.access(row.file_path).then(() => true, () => false) : false)));
    const staleDone = doneRows.filter((_, i) => !present[i]).map(({ id }) => id);
    if (staleDone.length) clearIssuesForRedownload(db, staleDone);
    // Asking for an issue by hand is a want: automation keeps after it if this
    // grab fails, and the Wanted page can say why it's there. (No-op where the
    // series' policy already wants it.)
    setIssueWants(db, seriesId, cvIssueIds, true, { reason: 'manual', userId: req.user?.id ?? null });
    queueIssues(db, ids);
    startDownloads(ids);
    res.json({ queued: ids.length });
  });

  // Re-download CV issues (e.g. a possibly corrupt copy). The current file(s)
  // stay put until a replacement exists: once the fresh grab is indexed as a
  // VALID file for the same issue, the import's supersede step removes the old
  // copy and the new one takes its name. A grab that never arrives (no source
  // had it, a client stalled) costs nothing.
  app.post('/api/collection/:id/redownload', async (req, res) => {
    const seriesId = Number(req.params.id);
    const cvIssueIds = Array.isArray(req.body.cvIssueIds) ? req.body.cvIssueIds.map(Number) : [];
    const ids = [];
    for (const cvid of cvIssueIds) {
      const ci = getCvIssue(db, cvid);
      if (!ci) continue;
      ids.push(ensureCvIssueRow(db, { seriesId, cvIssueId: cvid, number: ci.issue_number, title: ci.name }));
    }
    // A previously downloaded row is 'done' — and queueIssues refuses to queue
    // done rows. Reset status/file_path first (in-flight rows are left alone).
    clearIssuesForRedownload(db, ids);
    queueIssues(db, ids);
    startDownloads(ids);
    res.json({ queued: ids.length });
  });

  // Alternative search names for a volume (indexers that name it differently).
  app.post('/api/collection/:id/aliases', async (req, res) => res.json(await setAliases(Number(req.params.id), req.body?.aliases ?? '')));

  // Built-in metadata service: registration status + live round-trip test.
  // Provisions the instance key if this install doesn't have one yet (that IS
  // the registration), then proves it with a real authenticated search.
  app.post('/api/metadata/test', async (req, res) => {
    try {
      const { makeCvClient } = await import('./cv.js');
      // Live config when already in hosted mode so a provisioned key PERSISTS
      // (the persistence guard ignores clones); a clone only when the user is
      // on ComicVine-direct and just probing the built-in service.
      const cv = makeCvClient(config.metadataSource !== 'hosted' ? { ...config, metadataSource: 'hosted' } : config);
      await cv.search('batman');
      const tail = String(config.metadataInstanceKey || '').slice(-6);
      res.json({ ok: true, registered: true, message: `Registered and responding — instance key …${tail}` });
    } catch (e) {
      res.json({
        ok: false,
        registered: !!config.metadataInstanceKey,
        message: String(e?.message || e),
      });
    }
  });

  // Metadata providers (built-in + plugin-registered) for Settings → Metadata,
  // and a Test button that proves one with the unsaved form values.
  app.get('/api/metadata/providers', (req, res) => res.json(metadataProviders()));
  app.post('/api/metadata/providers/test', async (req, res) => res.json(await testMetadataProvider(req.body || {})));

  // ---- Manual multi-source search + grab (per issue) ----
  // Queries every enabled source that supports it; a pick is pinned to the issue
  // and downloaded via that source's normal path.
  const found = resultMemory();
  const withIds = (r) => (Array.isArray(r?.results) ? { ...r, results: found.remember(r.results) } : r);
  // What to grab: our own copy of a result we showed. After a restart nothing
  // is remembered; only someone who sets up the sources may then name one.
  const picked = (req) => {
    const claim = req.body?.result;
    if (!claim) return null;
    return found.recall(claim) || (users.roleGrants(db, req.user.role, 'settings.manage', permCatalog) ? claim : null);
  };
  const EXPIRED = { error: 'this search result has expired, search again' };
  app.post('/api/search', async (req, res) => res.json(withIds(await searchSources(req.body || {}))));
  app.post('/api/search/grab', (req, res) => {
    const b = req.body || {};
    if (!b.result || !b.seriesId || !b.cvIssueId) return res.status(400).json({ error: 'seriesId, cvIssueId and result required' });
    b.result = picked(req);
    if (!b.result) return res.status(409).json(EXPIRED);
    // A pack result (multi-issue) is downloaded + post-processed (import each
    // missing issue); a single issue is pinned and downloaded as one file.
    if (b.result.isPack) return res.json(grabSourcePack({ source: b.result.source, seriesId: b.seriesId, result: b.result }));
    const r = manualGrabResult(b);
    if (!r.error) startDownloads();
    res.json(r);
  });

  // ---- Multi-source PACK search + grab (per series) ----
  app.post('/api/packs/search', async (req, res) => res.json(withIds(await searchPacks(req.body || {}))));
  app.post('/api/packs/grab', async (req, res) => {
    const b = req.body || {};
    if (!b.result || !b.seriesId) return res.status(400).json({ error: 'seriesId and result required' });
    b.result = picked(req);
    if (!b.result) return res.status(409).json(EXPIRED);
    res.json(await grabPack({ source: b.result.source, seriesId: b.seriesId, result: b.result }));
  });

  // ---- Library tools ----
  // Dashboard stats aggregate the whole catalog (~1.2s of synchronous queries
  // at 320k series) — cache per visibility for a minute; it's a dashboard, not
  // a live feed, and recomputing it per visit blocked the event loop.
  const statsCache = new Map(); // includeRestricted → { at, data }
  const statsFirst = new Map(); // includeRestricted → the computation under way
  // Stale-while-revalidate: an expired entry is still served at once, and the
  // recompute runs after the response has gone out.
  app.get('/api/stats', async (req, res) => {
    const inclR = canRestricted(req);
    const hit = statsCache.get(inclR);
    if (hit) {
      res.json(hit.data);
      if (Date.now() - hit.at >= 60_000 && !hit.refreshing) {
        hit.refreshing = true;
        setImmediate(async () => {
          try { statsCache.set(inclR, { at: Date.now(), data: await stats({ includeRestricted: inclR }) }); }
          catch { hit.refreshing = false; }
        });
      }
      return;
    }
    // Several first visits at once share one computation.
    const first = statsFirst.get(inclR) || Promise.resolve(stats({ includeRestricted: inclR })).finally(() => statsFirst.delete(inclR));
    statsFirst.set(inclR, first);
    const data = await first;
    statsCache.set(inclR, { at: Date.now(), data });
    res.json(data);
  });
  app.get('/api/sources', (req, res) => res.json({ sources: listSources ? listSources() : [], cards: listSourceCards ? listSourceCards() : [] }));
  // Connection test for a toolkit-defined source, against the posted (unsaved)
  // form values. Matches the `/test$` → settings.manage access rule.
  app.post('/api/sources/:id/test', async (req, res) => {
    if (!testSource) return res.json({ ok: false, message: 'not available' });
    try { res.json(await testSource(String(req.params.id), req.body || {})); }
    catch (e) { res.json({ ok: false, message: String(e?.message || e) }); }
  });
  // Import history — what was added and from where (newest first, paged).
  app.get('/api/history', (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const source = req.query.source && req.query.source !== 'all' ? String(req.query.source) : null;
    const h = listImportHistory(db, { limit, offset, source });
    // The on-disk file path is a library-management detail — strip it for
    // viewers so a read-only account can't map the server's filesystem.
    if (!users.roleGrants(db, req.user.role, 'library.manage', permCatalog)) {
      h.items = h.items.map(({ path, ...rest }) => rest);
    }
    // Restricted series titles stay hidden from roles without the permission.
    if (!canRestricted(req)) {
      const rset = restrictedSeriesIds(db);
      h.items = h.items.filter((i) => !rset.has(i.series_id));
    }
    res.json(h);
  });
  // Failed downloads (durable — queue rows clear, this record doesn't).
  app.get('/api/history/failed', (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const r = listFailedGrabs(db, { limit, offset });
    if (!canRestricted(req)) {
      const rset = restrictedSeriesIds(db);
      r.rows = r.rows.filter((i) => i.series_id == null || !rset.has(i.series_id));
    }
    res.json(r);
  });
  // Blacklisted releases — usenet posts that failed to download and are skipped
  // on future auto-searches. Viewing + clearing needs downloads.grab (PERM_RULES).
  app.get('/api/blacklist', (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const r = listBlacklist(db, { limit, offset });
    if (!canRestricted(req)) {
      const rset = restrictedSeriesIds(db);
      r.rows = r.rows.filter((i) => i.series_id == null || !rset.has(i.series_id));
    }
    res.json(r);
  });
  // Un-blacklist one release (it becomes eligible for auto-grab again).
  app.delete('/api/blacklist/:id', (req, res) => res.json({ removed: deleteBlacklistEntry(db, Number(req.params.id), { restricted: canRestricted(req) }) }));
  app.post('/api/blacklist/clear', (req, res) => res.json({ cleared: clearBlacklist(db, { restricted: canRestricted(req) }) }));
  // Wanted — every missing issue across the collection (paged, filterable).
  app.get('/api/wanted', (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    res.json(listWantedIssues(db, {
      limit, offset,
      scope: req.query.scope === 'gaps' ? 'gaps' : 'wanted', // gaps = every missing issue, wanted or not
      sort: String(req.query.sort || 'series'),
      userFollowedOnly: req.query.followed === '1', // the "Following" chip = the caller's ☆ stars
      hideUnreleased: req.query.hideUnreleased === '1',
      search: String(req.query.q || '').trim(),
      includeRestricted: canRestricted(req),
      userId: req.user?.id ?? 0, // drives the ☆ badge column too
    }));
  });
  // ---- Support package ----
  // One zip with version, runtime, settings (secrets redacted), plugins,
  // libraries, jobs, recent downloads and the log — what a bug report needs.
  app.get('/api/support/package', async (req, res) => {
    if (!supportPackage) return res.status(501).json({ error: 'Support package not available' });
    try {
      const { buffer, filename } = await supportPackage();
      res.set('Content-Type', 'application/zip');
      res.set('Content-Disposition', `attachment; filename="${filename}"`);
      res.set('Cache-Control', 'no-store');
      res.send(buffer);
    } catch (e) {
      res.status(500).json({ error: `Could not build the support package: ${e?.message || e}` });
    }
  });

  // POST /api/support/send — build the package and hand it to the hosted
  // support service, which answers with a short code the user quotes in
  // their report. Same admin permission as the download.
  app.post('/api/support/send', async (req, res) => {
    if (!supportSend) return res.status(501).json({ error: 'Sending to support is not available' });
    try {
      const note = String(req.body?.note || '').slice(0, 200);
      res.json(await supportSend({ note }));
    } catch (e) {
      res.status(502).json({ error: String(e?.message || e) });
    }
  });

  // POST /api/support/mobile — a phone's diagnostics report. Wrapped into a
  // support package (full when the sender is an admin, lite otherwise) and
  // sent to the hosted support service; answers with the code.
  const mobileReports = new Map(); // user id → when they sent one
  app.post('/api/support/mobile', async (req, res) => {
    if (!supportSendMobile) return res.status(501).json({ error: 'Sending to support is not available' });
    const report = req.body && typeof req.body === 'object' ? req.body : {};
    if (JSON.stringify(report).length > 300 * 1024) return res.status(413).json({ error: 'Diagnostics report too large' });
    const recent = (mobileReports.get(req.user.id) || []).filter((t) => Date.now() - t < 60 * 60_000);
    if (recent.length >= 5) return res.status(429).json({ error: 'too many diagnostics reports, try again in an hour' });
    mobileReports.set(req.user.id, [...recent, Date.now()]);
    const full = !!users.roleGrants(db, req.user.role, 'settings.manage', permCatalog);
    try {
      res.json(await supportSendMobile({ report, full, user: { id: req.user.id, role: req.user.role } }));
    } catch (e) {
      res.status(502).json({ error: String(e?.message || e) });
    }
  });

  app.get('/api/tools', (req, res) => res.json(toolsState()));
  app.post('/api/tools/:tool', (req, res) => res.json(runTool(req.params.tool, req.body || {})));

  // ---- Library import ----
  app.get('/api/import', (req, res) => res.json(importState()));
  app.post('/api/import/scan', async (req, res) => res.json(await runImportScan({ fresh: !!req.body?.fresh })));
  app.post('/api/import/run', async (req, res) => res.json(await runImport({ restricted: canRestricted(req) })));
  app.post('/api/import/candidate/:id/match', (req, res) => {
    const { cvId, cvName, cvYear, cvImage } = req.body || {};
    if (!cvId) return res.status(400).json({ error: 'cvId required' });
    res.json(matchImportCandidate(Number(req.params.id), { cvId: Number(cvId), cvName, cvYear, cvImage }));
  });
  app.post('/api/import/candidate/:id/confirm', (req, res) => res.json(confirmImportCandidate(Number(req.params.id))));
  app.post('/api/import/candidate/:id/skip', (req, res) => res.json(skipImportCandidate(Number(req.params.id))));

  // Full info for one ComicVine issue (detail fetched on demand) + its file(s).
  app.get('/api/issue/:cvIssueId', async (req, res) => {
    try {
      // Direct-by-id lookup bypasses the filtered list surfaces — apply the
      // restricted check here too so ids can't be probed.
      if (!canRestricted(req) && isCvIssueRestricted(db, Number(req.params.cvIssueId))) {
        return res.status(404).json({ error: 'unknown issue' });
      }
      const info = await cvIssueInfo(Number(req.params.cvIssueId));
      if (!info) return res.status(404).json({ error: 'unknown issue' });
      res.json(info);
    } catch (e) {
      res.status(500).json({ error: String(e?.message || e) });
    }
  });

  // Every issue in the collection crediting a person, or featuring a character
  // or team — what the chips in the issue modal link to. `kind` and `name` come
  // from a chip the user clicked, so the match is exact.
  app.get('/api/issues/featuring', (req, res) => {
    const kind = String(req.query.kind || '');
    if (!['creator', 'character', 'team'].includes(kind)) return res.status(400).json({ error: 'kind must be creator, character or team' });
    const name = String(req.query.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });
    try {
      res.json({ kind, name, issues: issuesFeaturing(db, { kind, name, includeRestricted: canRestricted(req) }) });
    } catch (e) { res.status(500).json({ error: String(e?.message || e) }); }
  });

  app.get('/api/queue', (req, res) => {
    // Per-issue live status on each downloading row: the download monitor
    // (deferred torrent/usenet — progress + seeders) merged with the immediate
    // streaming map (state.queue.live — page/byte progress + speed). An issue is
    // only one or the other, so a simple per-id lookup across both suffices.
    const deferred = (queueProgress ? queueProgress() : {}) || {};
    const immediate = state.queue.live || {};
    const items = listQueue(db).map((it) => {
      const live = deferred[it.id] || immediate[it.id];
      return live ? { ...it, live } : it;
    });
    // Active pack grabs (0-day / per-series) — no issue rows, so they'd otherwise
    // be invisible here while downloading.
    const packLive = (packProgress ? packProgress() : {}) || {};
    const packs = activePackGrabs(db).map((g) => ({ ...g, live: packLive[g.id] || null }));
    // Books and audiobooks in flight — no issue rows either, so they'd be
    // invisible here while a source searches, downloads or a client fetches.
    const media = activeMedia ? activeMedia() : [];
    // Restricted series stay invisible to roles without the permission.
    const rset = canRestricted(req) ? null : restrictedSeriesIds(db);
    res.json({
      items: rset ? items.filter((i) => !rset.has(i.series_id)) : items,
      packs: rset ? packs.filter((p) => p.series_id == null || !rset.has(p.series_id)) : packs,
      media,
      paused: !!state.queue.paused,
      running: !!state.queue.running,
      current: state.queue.current || null,
    });
  });

  // Cancel an in-flight grab (issue or pack): removed from the client, issue back
  // to pending.
  app.post('/api/grabs/:id/cancel', async (req, res) => {
    res.json(await cancelGrab(Number(req.params.id)));
  });

  // Bulk actions on collection series (rail multi-select): follow / unfollow /
  // download-missing / remove (keeps files — bulk file deletion is too sharp).
  const BULK_PERMS = { follow: 'library.view', unfollow: 'library.view', 'download-missing': 'downloads.grab' };
  app.post('/api/collection/bulk', async (req, res) => {
    const action = String(req.body?.action || '');
    const need = (Object.hasOwn(BULK_PERMS, action) && BULK_PERMS[action]) || 'library.manage';
    if (!users.roleGrants(db, req.user.role, need, permCatalog)) {
      return res.status(403).json({ error: `your role doesn't include the permission: ${permCatalog.get(need)?.label || need}` });
    }
    const seesAll = canRestricted(req);
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [])
      .filter((id) => seesAll || !isSeriesRestricted(db, id));
    if (!ids.length) return res.status(400).json({ error: 'ids required' });
    if (action === 'follow' || action === 'unfollow') {
      // Personal follows — the actor's own pull list, not the monitor flag.
      for (const id of ids) setUserFollow(db, req.user.id, id, action === 'follow');
      return res.json({ done: ids.length });
    }
    if (action === 'monitor') {
      // Bulk monitoring policy: all / new (from the newest known issue) / none.
      const monitor = String(req.body?.monitor || '');
      if (!MONITOR_STATES.includes(monitor)) return res.status(400).json({ error: 'monitor must be all, new or none' });
      for (const id of ids) setMonitor(db, id, monitor);
      return res.json({ done: ids.length });
    }
    if (action === 'move-library') {
      // Bulk move into a library (or back to the default with libraryId null).
      // Same semantics as the single-series move: the library's type (and
      // restricted flag) ride along.
      const libraryId = req.body?.libraryId ?? null;
      try { for (const id of ids) assignSeriesLibrary(db, id, libraryId); }
      catch (e) { return res.status(400).json({ error: String(e?.message || e) }); }
      return res.json({ done: ids.length });
    }
    if (action === 'remove') {
      let n = 0;
      for (const id of ids) { try { await deleteComic(id, { deleteFiles: false }); n++; } catch { /* skip */ } }
      return res.json({ done: n });
    }
    if (action === 'download-missing') {
      const qids = [];
      for (const sid of ids) {
        const s = getSeriesById(db, sid);
        if (!s?.cv_id) continue;
        const missing = db.prepare(`SELECT ci.comicvine_id id, ci.issue_number, ci.name FROM cv_issues ci
          WHERE ci.cv_series_id=? AND NOT EXISTS (SELECT 1 FROM library_files lf WHERE lf.cv_issue_id=ci.comicvine_id AND lf.valid=1)`).all(s.cv_id);
        for (const m of missing) qids.push(ensureCvIssueRow(db, { seriesId: sid, cvIssueId: m.id, number: m.issue_number, title: m.name }));
        setIssueWants(db, sid, missing.map((m) => m.id), true, { reason: 'manual', userId: req.user?.id ?? null });
      }
      queueIssues(db, qids);
      startDownloads(qids);
      return res.json({ queued: qids.length });
    }
    res.status(400).json({ error: 'unknown action' });
  });

  // Queue one tracked weekly release (series + issue number) straight from the
  // Releases drawer.
  app.post('/api/releases/download', async (req, res) => {
    const seriesId = Number(req.body?.seriesId);
    const number = String(req.body?.number ?? '');
    const s = getSeriesById(db, seriesId);
    if (!s?.cv_id) return res.status(400).json({ error: 'series not matched to a metadata record' });
    const want = normalizeNumber(number);
    const find = () => listCvIssues(db, s.cv_id).find((x) => normalizeNumber(x.issue_number) === want);
    let ci = find();
    // A release-day issue is often newer than the cached volume: refresh the
    // volume once and look again before giving up.
    if (!ci && typeof refreshVolume === 'function') {
      try { await refreshVolume(seriesId); } catch { /* the message below explains */ }
      ci = find();
    }
    if (!ci) return res.status(404).json({ error: `this issue isn't listed at the metadata source yet — try again in a day or two (#${number})` });
    const id = ensureCvIssueRow(db, { seriesId, cvIssueId: ci.comicvine_id, number: ci.issue_number, title: ci.name });
    setIssueWants(db, seriesId, [ci.comicvine_id], true, { reason: 'release', userId: req.user?.id ?? null });
    queueIssues(db, [id]);
    startDownloads([id]);
    res.json({ queued: 1 });
  });

  // Queue every wanted issue matching the CURRENT Wanted filters (bounded).
  app.post('/api/wanted/download-all', (req, res) => {
    const b = req.body || {};
    const { items } = listWantedIssues(db, {
      limit: 500, offset: 0,
      scope: b.scope === 'gaps' ? 'gaps' : 'wanted',
      userFollowedOnly: !!b.followed, hideUnreleased: !!b.hideUnreleased,
      search: String(b.q || '').trim(),
      userId: req.user?.id ?? 0, // "download all my Following" respects the caller's stars
      includeRestricted: canRestricted(req), // only what the caller's Wanted list shows
    });
    const ids = [];
    const bySeries = new Map();
    for (const it of items) {
      // Skip ones already moving through the pipeline.
      if (it.queue_status && ['queued', 'grabbed', 'downloading', 'tagging'].includes(it.queue_status)) continue;
      ids.push(ensureCvIssueRow(db, { seriesId: it.series_id, cvIssueId: it.cv_issue_id, number: it.issue_number, title: it.issue_name }));
      if (!bySeries.has(it.series_id)) bySeries.set(it.series_id, []);
      bySeries.get(it.series_id).push(it.cv_issue_id);
    }
    // Downloading a gap by hand is a want (no-op for issues the policy already wants).
    for (const [sid, cvIds] of bySeries) setIssueWants(db, sid, cvIds, true, { reason: 'manual', userId: req.user?.id ?? null });
    queueIssues(db, ids);
    startDownloads(ids);
    res.json({ queued: ids.length });
  });

  app.post('/api/queue/pause', (req, res) => { state.queue.paused = true; res.json({ paused: true }); });
  app.post('/api/queue/resume', (req, res) => { state.queue.paused = false; res.json({ paused: false }); });
  app.post('/api/queue/clear', (req, res) => { res.json({ cleared: cancelQueued(db, { restricted: canRestricted(req) }) }); });

  // Filter-chip keys — the badges are independent of the active filter, so
  // switching chips never changes them.
  const COLLECTION_CHIP_KEYS = ['all', 'incomplete', 'followed', 'monitored', 'unmonitored', 'ongoing', 'ended', 'problems', 'empty', 'unmatched', 'manga'];
  // Chip counts run OFF the main thread (worker + its own read-only WAL
  // connection) behind a short TTL cache. better-sqlite3 is synchronous, and
  // this is the app's heaviest read: inline it froze the event loop ~0.5-1s at
  // 320k series, stalling page/cover requests behind it — the "switching
  // libraries takes seconds" symptom. Cache staleness only affects badge
  // numbers, never the rows.
  initCountWorker(config.dbPath);
  const countsCache = new Map(); // key → { at, promise, refreshing }
  const COUNTS_TTL_MS = 30_000;
  const computeCounts = async (opts) => {
    if (opts.search) updateSearchIndex(db);
    const { sql, params } = buildCollCountSql(opts);
    const off = workerGetRow(sql, params);
    const row = off ? await off : db.prepare(sql).get(params); // sync fallback if the worker is unavailable
    return collCountRowToResult(opts.keys, row || {});
  };
  // Stale-while-revalidate: a cached entry is served IMMEDIATELY no matter its
  // age — staleness only triggers a background refresh on the worker. Combined
  // with the boot-time pre-warm below, an interactive request never waits on a
  // count recompute; the TTL is just the refresh cadence for the badges.
  const swrGet = (cache, key, compute) => {
    const hit = cache.get(key);
    if (hit) {
      if (Date.now() - hit.at >= COUNTS_TTL_MS && !hit.refreshing) {
        hit.refreshing = true;
        compute()
          .then((v) => cache.set(key, { at: Date.now(), promise: Promise.resolve(v) }))
          .catch(() => { hit.refreshing = false; }); // keep serving stale; retry next hit
      }
      return hit.promise;
    }
    const promise = compute();
    promise.catch(() => cache.delete(key)); // never cache a failure
    if (cache.size > 200) cache.clear(); // search/facet keys are unbounded — cap crudely
    cache.set(key, { at: Date.now(), promise });
    return promise;
  };
  const countsFor = (opts) => {
    const key = JSON.stringify([opts.userId, opts.includeRestricted, opts.library ?? null, opts.search || '',
      opts.filter || 'all', opts.restrictIds || null, opts.excludeIds || null, opts.collectionsOnly || false, opts.excludeSelfDescribed || false, opts.keys]);
    return swrGet(countsCache, key, () => computeCounts(opts));
  };
  // A facet selection's answer, from the first collection filter that claims
  // it; later resolvers aren't run. A resolver returns the matching series ids
  // (an array), or { excludeIds } = "the whole scope except these" — far
  // smaller for "unread" in a big library than listing every match.
  const facetIds = (selection, ctx) => {
    for (const f of registeredCollectionFilters()) {
      let r = null;
      try { r = f.resolve(selection, { ...ctx, canExclude: true }); } catch { /* resolver failed: not ours */ }
      if (Array.isArray(r)) return { restrictIds: r };
      if (r && Array.isArray(r.excludeIds)) return { excludeIds: r.excludeIds };
    }
    return null;
  };
  // The A-Z rail's offsets come from the same count pass as the chips, so they
  // run on the worker behind the same stale-while-revalidate cache.
  const jumpCache = new Map();
  const jumpFor = (opts) => {
    const key = JSON.stringify([opts.letter ? String(opts.letter).toUpperCase().slice(0, 1) : '*', opts.userId, opts.includeRestricted,
      opts.library ?? null, opts.search || '', opts.filter || 'all', opts.restrictIds || null, opts.excludeIds || null, opts.collectionsOnly || false]);
    const compute = async () => {
      if (opts.search) updateSearchIndex(db);
      const { sql, params } = opts.letter ? collectionJumpQuery(opts) : collectionBucketsQuery(opts);
      const off = workerGetRow(sql, params);
      const row = off ? await off : db.prepare(sql).get(params);
      return opts.letter ? { offset: jumpOffsetFromRow(row) } : bucketsFromRow(row);
    };
    return swrGet(jumpCache, key, compute);
  };
  // Pre-warm a user's per-library counts the moment they ping /api/status (the
  // first thing every client does), so by the time they click into a library
  // the cache is already hot — no cold first switch after a server restart.
  // Fire-and-forget on the worker; throttled per user to the refresh cadence.
  const countsWarmedAt = new Map(); // userId → ts
  const warmChipCounts = (req, libraries) => {
    try {
      const uid = req.user.id;
      if (Date.now() - (countsWarmedAt.get(uid) || 0) < COUNTS_TTL_MS) return;
      countsWarmedAt.set(uid, Date.now());
      const inclR = canRestricted(req);
      for (const lib of [null, ...libraries.map((l) => l.id)]) {
        countsFor({ keys: COLLECTION_CHIP_KEYS, filter: 'all', search: '', includeRestricted: inclR, userId: uid, library: lib }).catch(() => {});
      }
    } catch { /* warming is best-effort */ }
  };
  app.get('/api/collection', async (req, res) => {
    const opts = { filter: req.query.filter, search: req.query.search, sort: req.query.sort, includeRestricted: canRestricted(req), userId: req.user.id, library: req.query.library ? Number(req.query.library) : null,
      collectionsOnly: req.query.collections === '1' || req.query.collections === 'true' };
    // Faceted filtering: a plugin (Shelves) resolves the opaque ?facet= selection
    // into matching series ids that narrow the real grid. Empty/no selection →
    // null (no restriction); a selection matching nothing → [] (no rows).
    if (req.query.facet) {
      try {
        const ids = facetIds(JSON.parse(req.query.facet), { db, userId: req.user.id, includeRestricted: opts.includeRestricted, library: opts.library });
        if (ids) Object.assign(opts, ids);
      } catch { /* malformed facet param → ignore */ }
    }
    // Paginated shape ({ rows, total, counts }): filter/sort/search are pushed
    // into SQL and only a page (limit≤500, default 200) is returned — so the
    // Library grid stays fast at 150k rows. counts=1 (default here) fuses the
    // filter-independent chip counts into the same request; loadMore passes
    // counts=0 to skip that lean pass on scroll.
    if (req.query.limit != null || req.query.offset != null) {
      const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 200));
      const offset = Math.max(0, Number(req.query.offset) || 0);
      const keys = req.query.counts === '0' ? [] : COLLECTION_CHIP_KEYS;
      // native=1: comics and manga only, as the unpaged list gives the mobile
      // apps. The reply says `native: true` so an app can tell this server
      // honoured it (an older one would silently mix in books and audiobooks).
      const native = req.query.native === '1';
      if (native) opts.excludeSelfDescribed = true;
      const mark = (body) => (native ? { ...body, native: true } : body);
      if (!keys.length) return res.json(mark(collectionPage(db, { ...opts, keys: [], limit, offset })));
      try {
        // Rows synchronously (fast-path, ~10ms) while the heavy counts run on
        // the worker (or come from cache) — same fused response shape.
        const countsP = countsFor({ ...opts, keys });
        const page = collectionPage(db, { ...opts, keys: [], limit, offset });
        const { counts, total } = await countsP;
        return res.json(mark({ rows: page.rows, counts, total }));
      } catch {
        return res.json(mark(collectionPage(db, { ...opts, keys, limit, offset }))); // sync fallback
      }
    }
    // Legacy fused shape: the whole set + counts in one scan ({ rows, counts }),
    // preserved for any pre-pagination caller that passes counts without a limit.
    if (req.query.counts) return res.json(collectionPage(db, { ...opts, keys: COLLECTION_CHIP_KEYS }));
    // Legacy array shape (no params) — the native mobile apps (Android/iOS)
    // consume this unpaginated list. They can't yet page or render the on-demand
    // ebook catalog (150k self-described entries) and OOM on the full set, so
    // restrict it to the native comic/manga libraries until the mobile clients
    // add pagination + ebook support. The web SPA always passes limit (above).
    // The whole list is rebuilt only when the database has changed since the
    // last build for this user and scope; repeat loads reuse the JSON.
    const key = JSON.stringify([opts.userId, opts.includeRestricted, opts.library, opts.filter || '', opts.search || '', opts.sort || '', opts.restrictIds || null, opts.excludeIds || null, opts.collectionsOnly]);
    const version = dbVersion(db);
    let hit = mobileListCache.get(key);
    if (!hit || hit.version !== version) {
      hit = { version, body: await mobileList({ ...opts, excludeSelfDescribed: true }) };
      // Bounded by number and by size: one reply of a very large library can be 100 MB.
      mobileListCache.delete(key);
      if (mobileListCache.size >= 50) mobileListCache.delete(mobileListCache.keys().next().value);
      let room = 48 * 1024 * 1024 - hit.body.length;
      for (const [k, v] of [...mobileListCache].reverse()) if ((room -= v.body.length) < 0) mobileListCache.delete(k);
      if (hit.body.length <= 48 * 1024 * 1024) mobileListCache.set(key, hit);
    }
    res.type('application/json').send(hit.body);
  });
  const mobileListCache = new Map();
  // Built on the worker, which has its own connection to the same file. A
  // search can ask plugins, and those only run here.
  const mobileList = async (opts) => {
    if (!opts.search && db.name === workerDb()) {
      try { const body = await workerCall('collection', opts); if (body) return body; } catch { /* here, then */ }
    }
    return JSON.stringify(collectionSeries(db, opts));
  };
  // Per-filter counts for the library filter chips (independent of the active
  // filter, so switching chips doesn't change the badges). Accepts the same
  // facet/collections scope as /api/collection so the SPA can fetch counts in
  // parallel with the page instead of fusing them into one blocking request.
  app.get('/api/collection/counts', async (req, res) => {
    // The active filter's own number too: the list needs it to know where it
    // ends, and a library type (books, say) has no badge.
    const active = String(req.query.filter || '');
    const typed = active === 'comics' || SERIES_TYPES.includes(active);
    const opts = {
      keys: typed && !COLLECTION_CHIP_KEYS.includes(active) ? [...COLLECTION_CHIP_KEYS, active] : COLLECTION_CHIP_KEYS, filter: 'all',
      search: req.query.search, includeRestricted: canRestricted(req), userId: req.user.id,
      library: req.query.library ? Number(req.query.library) : null,
      collectionsOnly: req.query.collections === '1' || req.query.collections === 'true',
    };
    if (req.query.facet) {
      try {
        const ids = facetIds(JSON.parse(req.query.facet), { db, userId: req.user.id, includeRestricted: opts.includeRestricted, library: opts.library });
        if (ids) Object.assign(opts, ids);
      } catch { /* malformed facet param → ignore */ }
    }
    try {
      res.json((await countsFor(opts)).counts); // worker + cache; same shape as before
    } catch {
      res.json(collectionCounts(db, opts)); // sync fallback
    }
  });

  // Row offset of the first series in a letter's bucket, for the A-Z quick-jump
  // rail. Same filter/search/library/facet scope as /api/collection, so the
  // offset lands in the exact list the grid is showing. Only meaningful under
  // the default title (A-Z) sort — the rail is hidden for other sorts.
  app.get('/api/collection/jump', async (req, res) => {
    const opts = {
      letter: req.query.letter, filter: req.query.filter, search: req.query.search,
      includeRestricted: canRestricted(req), userId: req.user.id,
      library: req.query.library ? Number(req.query.library) : null,
      collectionsOnly: req.query.collections === '1' || req.query.collections === 'true',
    };
    if (req.query.facet) {
      try {
        const ids = facetIds(JSON.parse(req.query.facet), { db, userId: req.user.id, includeRestricted: opts.includeRestricted, library: opts.library });
        if (ids) Object.assign(opts, ids);
      } catch { /* malformed facet param → ignore */ }
    }
    try {
      res.json(await jumpFor(opts)); // one letter's offset, or all 26 at once (rail preload)
    } catch {
      res.json(req.query.letter ? { offset: 0 } : { '#': 0 });
    }
  });

  // ---- Explicit libraries (named containers with a behavior type) ----
  // Viewing the list only needs library.view; creating, editing or deleting
  // one needs settings.manage (see requiredPermission). Deleting a library unassigns its series — files
  // and series are never deleted here.
  // Libraries OWN the storage locations: the legacy rootFolders setting is
  // derived from their folders (first library = default filing target), so
  // every scan/filing code path keeps working unchanged.
  // The default library's folders lead, so the legacy first-root fallback
  // follows the chosen default rather than whichever library is listed first.
  const syncRootsFromLibraries = () => {
    const home = defaultLibrary(db)?.id;
    const libs = listLibraries(db).sort((a, b) => (b.id === home) - (a.id === home));
    const folders = libs.flatMap((l) => libraryFolders(l.root_folder));
    if (typeof saveSettings === 'function') saveSettings({ rootFolders: folders.join('\n') });
  };
  app.get('/api/libraries', (req, res) => res.json({
    libraries: listLibraries(db).filter((l) => !l.restricted || canRestricted(req)),
    // Where new comic series land when nothing names a library.
    defaultId: defaultLibrary(db)?.id ?? null,
    // Assignable types: the core pair + anything a plugin registered — the
    // Settings type selector is built from this, so a type only appears when
    // something actually implements its behavior.
    types: [
      { id: 'comic', label: 'Comics' }, { id: 'manga', label: 'Manga' },
      ...pluginLibraryTypes().map((t) => ({ id: t.id, label: t.label })),
    ],
  }));
  // A new/edited library of a plugin-owned type indexes immediately —
  // fire-and-forget, so the settings UI never waits on a folder walk.
  const kickLibraryScanners = (libraryId, type) => {
    for (const s of registeredLibraryScanners()) {
      if (s.type !== String(type || '').toLowerCase()) continue;
      Promise.resolve(s.scan({ libraryId })).catch((e) => console.warn(`library scan (${s.type}):`, e?.message || e));
    }
  };
  app.post('/api/libraries', (req, res) => {
    try { const id = createLibrary(db, { name: req.body?.name, type: req.body?.type || 'comic', rootFolder: req.body?.rootFolder }); syncRootsFromLibraries(); kickLibraryScanners(id, req.body?.type); res.json({ id, libraries: listLibraries(db) }); }
    catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  // Registered before /:id, which would otherwise take 'order' as an id.
  // Reorder: the sidebar, the Library page and every library list follow it.
  app.post('/api/libraries/order', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
    if (!ids) return res.status(400).json({ error: 'ids must be a list of library ids' });
    reorderLibraries(db, ids);
    res.json({ libraries: listLibraries(db), defaultId: defaultLibrary(db)?.id ?? null });
  });
  app.post('/api/libraries/:id', (req, res) => {
    try { updateLibrary(db, Number(req.params.id), { name: req.body?.name, type: req.body?.type, rootFolder: req.body?.rootFolder, folderPattern: req.body?.folderPattern, restricted: req.body?.restricted, sortOrder: req.body?.sortOrder, tagPlacement: req.body?.tagPlacement, metadataSources: req.body?.metadataSources }); syncRootsFromLibraries(); const lib = listLibraries(db).find((l) => l.id === Number(req.params.id)); kickLibraryScanners(lib?.id, lib?.type); res.json({ libraries: listLibraries(db) }); }
    catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  app.post('/api/libraries/:id/default', (req, res) => {
    try { setDefaultLibrary(db, Number(req.params.id)); syncRootsFromLibraries(); res.json({ libraries: listLibraries(db), defaultId: defaultLibrary(db)?.id ?? null }); }
    catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  app.delete('/api/libraries/:id', (req, res) => { const removed = deleteLibrary(db, Number(req.params.id)); syncRootsFromLibraries(); res.json({ removed, libraries: listLibraries(db) }); });
  // Move a series into a library (null/absent = back to the default library).
  app.post('/api/collection/:id/library', (req, res) => {
    try { assignSeriesLibrary(db, Number(req.params.id), req.body?.libraryId ?? null); res.json({ ok: true }); }
    catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  app.get('/api/collection/:id', async (req, res) => {
    // A restricted series is invisible to roles without the permission.
    if (!canRestricted(req) && isSeriesRestricted(db, Number(req.params.id))) return res.status(404).json({ error: 'not found' });
    const d = await seriesDetail(db, Number(req.params.id), req.user.id);
    // (Asked again: the files were looked up in between.)
    if (!d || (!canRestricted(req) && isSeriesRestricted(db, Number(req.params.id)))) return res.status(404).json({ error: 'not found' });
    const row = getSeriesById(db, Number(req.params.id));
    // What ships next for this series, from the weekly release list (this
    // week + next), so the page can say "Next: #12 · 16 Sep".
    d.upcoming = (state.releasesUpcoming || []).filter((u) => u.seriesId === Number(req.params.id))
      .map(({ number, shipdate, issueId, owned, collected, week, year }) => ({ number, shipdate, issueId, owned, collected, week, year }));
    if (row) {
      // For an unmatched comic with no pinned path and no files, the fallback
      // would derive a folder from the source title — show "not set" instead.
      const derivable = d.source !== 'unmatched' || row.path || (d.files || []).length;
      d.location = derivable ? resolveSeriesDir(db, row) : null;
      d.defaultLocation = derivable ? defaultRootedDir(db, row) : null;
    }
    // Explain unlinked files: the number BackIssue read (tag first, then filename).
    if (Array.isArray(d.unlinkedFiles)) {
      const naming = seriesNaming(db, Number(req.params.id));
      d.unlinkedFiles = d.unlinkedFiles.map((f) => {
        const number = fileIssueKeys(f, naming)[0] ?? null;
        return { ...f, number, fromTag: number != null && number === (fileIssueKeys({ ...f, name: '' }, naming)[0] ?? null) };
      });
    }
    return res.json(d);
  });
  // Flag/unflag a series as mature/restricted (library.manage via the default).
  app.post('/api/collection/:id/restricted', (req, res) => {
    setSeriesRestricted(db, Number(req.params.id), !!(req.body || {}).restricted);
    res.json({ restricted: isSeriesRestricted(db, Number(req.params.id)) });
  });
  // Set the series' library type (comic / manga / …) — library.manage via the
  // default POST rule, pinned explicitly in PERM_RULES.
  app.post('/api/collection/:id/type', (req, res) => {
    const type = String((req.body || {}).type || '');
    try { setSeriesType(db, Number(req.params.id), type); } catch (e) { return res.status(400).json({ error: String(e?.message || e) }); }
    res.json({ type });
  });
  // Metadata editor (library.manage via the default POST rule). Edits write
  // to the display columns and lock those fields against refreshes; reset
  // drops the locks so the next refresh restores source values.
  app.post('/api/collection/:id/metadata', (req, res) => {
    const series = getSeriesById(db, Number(req.params.id));
    if (!series?.cv_id) return res.status(400).json({ error: 'not matched to a metadata record' });
    if (req.body?.reset) { resetCvSeriesUser(db, series.cv_id); return res.json({ reset: true }); }
    res.json(updateCvSeriesUser(db, series.cv_id, req.body?.fields || {}));
  });
  app.post('/api/issue/:cvId/metadata', (req, res) => {
    const id = Number(req.params.cvId);
    if (req.body?.reset) { resetCvIssueUser(db, id); return res.json({ reset: true }); }
    res.json(updateCvIssueUser(db, id, req.body?.fields || {}));
  });
  // Background jobs.
  app.get('/api/jobs', (req, res) => res.json(listJobs()));
  app.post('/api/jobs/clear', (req, res) => res.json({ remaining: clearJobs() }));
  // Application logs (recent warnings/errors, so users can see why things failed).
  app.get('/api/logs', (req, res) => res.json(listLogs({ level: req.query.level || 'all', category: req.query.category || 'all', limit: Number(req.query.limit) || 300 })));
  app.post('/api/logs/clear', (req, res) => res.json({ cleared: clearLogs() }));
  // Scheduled tasks: list, update ({ cron?, enabled? }), run now.
  app.get('/api/schedules', (req, res) => res.json(listSchedules()));
  app.post('/api/schedules/:key', (req, res) => {
    const { cron, enabled } = req.body || {};
    if (cron == null && enabled == null) return res.status(400).json({ error: 'cron or enabled required' });
    const r = setScheduleCron(req.params.key, { cron, enabled });
    if (r.error) return res.status(r.error === 'unknown task' ? 404 : 400).json(r);
    res.json(r);
  });
  app.post('/api/schedules/:key/run', (req, res) => {
    res.json({ started: !!runScheduleNow(req.params.key) });
  });
  // Weekly new-release check for tracked comics.
  app.post('/api/releases/check', (req, res) => {
    res.json(checkReleases(req.body || {}));
  });
  app.get('/api/releases', (req, res) => {
    let r = state.releases || { running: false };
    // Drop releases of tracked series the role can't see (mature/restricted).
    if (r.releases && !canRestricted(req)) {
      const restricted = new Set(db.prepare('SELECT id FROM series WHERE restricted=1').all().map((x) => x.id));
      if (restricted.size) r = { ...r, releases: r.releases.filter((it) => !(it.seriesId && restricted.has(it.seriesId))) };
    }
    res.json(r);
  });
  // (Re)write ComicVine metadata into every owned file of a comic.
  app.post('/api/collection/:id/tag', async (req, res) => {
    res.json(await tagSeriesFiles(Number(req.params.id), { onlyUntagged: !!req.body?.onlyUntagged }));
  });

  app.post('/api/collection/:id/cleanup', async (req, res) => {
    res.json(await cleanupSeriesFiles(Number(req.params.id)));
  });
  app.get('/api/tag-files', (req, res) => res.json(state.tagFiles || { running: false }));
  // Refresh a comic's metadata + issue list from ComicVine.
  app.post('/api/collection/:id/refresh', async (req, res) => {
    try { res.json(await refreshVolume(Number(req.params.id))); }
    catch (e) { res.status(502).json({ error: String(e?.message || e) }); }
  });
  // Remove a comic from the collection (optionally delete its files on disk).
  app.post('/api/collection/:id/delete', async (req, res) => {
    try { res.json(await deleteComic(Number(req.params.id), { deleteFiles: !!(req.body && req.body.deleteFiles) })); }
    catch (e) { res.status(500).json({ error: String(e?.message || e) }); }
  });
  // Scan just this comic's folder to detect owned issues (per-volume index).
  app.post('/api/collection/:id/scan', async (req, res) => {
    res.json(await scanSeriesFolder(Number(req.params.id)));
  });
  // Rename/move THIS series' files to the configured folder/file patterns.
  // { dryRun:true } returns the planned moves; otherwise it performs them.
  app.post('/api/collection/:id/refile', async (req, res) => {
    const row = getSeriesById(db, Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'no such series' });
    if (!canRefile(row)) return res.status(400).json({ error: 'match this series to a metadata record first — its files can’t be organized without publisher/title/year' });
    try {
      if ((req.body || {}).dryRun) return res.json({ plan: await planSeries(db, row) });
      res.json(await refileSeries(db, row));
    } catch (e) { res.status(500).json({ error: String(e?.message || e) }); }
  });
  // Library-wide reorganize (a manual maintenance tool — never automatic).
  // Execution is a background job: the POST starts it, the status endpoint
  // reports progress, and it also appears on the Jobs page.
  app.get('/api/library/refile-plan', async (req, res) => {
    try { res.json(await planLibrary(db)); } catch (e) { res.status(500).json({ error: String(e?.message || e) }); }
  });
  app.post('/api/library/refile', (req, res) => {
    const r = runLibraryRefile();
    if (r.busy) return res.status(409).json({ error: 'a reorganize is already running' });
    res.json(r);
  });
  app.get('/api/library/refile-status', (req, res) => res.json(refileState()));
  // Live preview for the settings pattern fields — render a sample path.
  app.post('/api/naming/preview', (req, res) => {
    const { folderPattern, filePattern } = req.body || {};
    const s = { title: 'Batman', publisher: 'DC Comics', year: '2011' };
    const iss = { issue_number: '1', title: 'The Court of Owls, Part One', cover_date: '2011-11-01' };
    try {
      const folder = seriesFolderFromPattern(s, folderPattern);
      const file = fileStemFromPattern(s, iss, filePattern) + '.cbz';
      res.json({ folder, file, example: `${folder}/${file}` });
    } catch (e) { res.status(400).json({ error: String(e?.message || e) }); }
  });
  app.get('/api/scan-folder', (req, res) => res.json(state.scanFolder || { running: false }));
  // Set (or clear, with empty) a comic's folder on disk.
  // Assign one of the series' files to an issue by hand — for a file the app
  // read no number from, or the wrong one. { path, cvIssueId } links it and
  // remembers the choice per file path, so rescans, re-matches and metadata
  // refreshes keep it; { path, cvIssueId: null } forgets it and re-reads the
  // number as usual.
  app.post('/api/collection/:id/assign-file', (req, res) => {
    const id = Number(req.params.id);
    const row = getSeriesById(db, id);
    if (!row) return res.status(404).json({ error: 'no such series' });
    const p = String(req.body?.path || '');
    const f = p ? getLibraryFile(db, p) : null;
    if (!f || f.series_id !== id) return res.status(400).json({ error: 'that file is not in this series' });
    const raw = req.body?.cvIssueId;
    const cvIssueId = raw == null || raw === '' ? null : Number(raw);
    if (cvIssueId != null) {
      const ci = Number.isFinite(cvIssueId) ? getCvIssue(db, cvIssueId) : null;
      if (!ci || !row.cv_id || ci.cv_series_id !== row.cv_id) return res.status(400).json({ error: 'that issue is not in this volume' });
      setFileIssueOverride(db, p, cvIssueId);
    } else {
      clearFileIssueOverride(db, p);
    }
    if (row.cv_id) linkFilesToCv(db, id, row.cv_id);
    else linkFileCvIssue(db, p, cvIssueId);
    const after = getLibraryFile(db, p);
    logInfo(cvIssueId != null ? `Assigned "${f.name}" to ComicVine issue ${cvIssueId} by hand` : `Cleared the hand assignment of "${f.name}"`, 'library');
    res.json({ ok: true, cvIssueId: after?.cv_issue_id ?? null });
  });

  app.post('/api/collection/:id/path', (req, res) => {
    const wanted = String(req.body?.path || '').trim() || null; // checked as it is saved
    // Library folders are set by an administrator; a series can go anywhere
    // inside them, and only with the same permission outside them or in a whole
    // library folder (a scan would give the series every comic in it).
    if (wanted && !users.roleGrants(db, req.user.role, 'settings.manage', permCatalog)
      && (!rootOf(wanted, libraryRoots()) || libraryRoots().some((r) => rootOf(r, [wanted])))) {
      return res.status(403).json({ error: 'choose a folder inside one of the library folders' });
    }
    setSeriesPath(db, Number(req.params.id), wanted);
    const row = getSeriesById(db, Number(req.params.id));
    res.json({ path: row?.path || null, location: row ? resolveSeriesDir(db, row) : null });
  });
  // Monitoring policy — what download automation fetches (library.manage).
  // Body: { monitor: 'all' | 'new' | 'none', from?: issueNumber, clearPicks?: bool }
  // or the legacy { monitored: bool } (all / none) the mobile apps send.
  app.post('/api/collection/:id/monitor', (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const monitor = typeof b.monitor === 'string' ? b.monitor : (b.monitored ? 'all' : 'none');
    if (!MONITOR_STATES.includes(monitor)) return res.status(400).json({ error: 'monitor must be all, new or none' });
    if (!getSeriesById(db, id)) return res.status(404).json({ error: 'not found' });
    if (b.clearPicks === true) clearIssuePicks(db, id);
    res.json(setMonitor(db, id, monitor, { from: b.from ?? null }));
  });
  // Per-issue wants — { cvIssueIds, want: true|false } cherry-picks or skips
  // issues regardless of the series' policy; { cvIssueIds, clear: true } goes
  // back to the policy. Returns each issue's resulting want state. Guarded like
  // Download (DOWNLOAD_RULES): asking for an issue is asking for a download.
  app.post('/api/collection/:id/wanted', (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const cvIssueIds = Array.isArray(b.cvIssueIds) ? b.cvIssueIds.map(Number).filter(Boolean) : [];
    if (!cvIssueIds.length) return res.status(400).json({ error: 'cvIssueIds required' });
    if (!getSeriesById(db, id)) return res.status(404).json({ error: 'not found' });
    const want = b.clear === true ? null : !!b.want;
    const r = setIssueWants(db, id, cvIssueIds, want, { reason: String(b.reason || 'manual').slice(0, 64), userId: req.user?.id ?? null });
    res.json({ ...r, issues: wantStates(db, id, cvIssueIds) });
  });
  // PERSONAL follow — the signed-in user's own pull list (any library.view user;
  // see PERM_RULES). No effect on automation.
  app.post('/api/collection/:id/follow', (req, res) => {
    const follow = !!(req.body && req.body.follow);
    setUserFollow(db, req.user.id, Number(req.params.id), follow);
    res.json({ followed: follow });
  });

  // --- ComicVine metadata ---
  app.post('/api/cv/match', (req, res) => {
    runCvMatch();
    res.json({ started: true });
  });
  app.get('/api/cv', (req, res) => res.json(state.cv || { running: false }));
  app.get('/api/cv/search', async (req, res) => {
    try {
      // Search with the destination library's metadata sources: the one
      // asked for, else the library of the series being matched, else the
      // manga library for the manga lane, else the default library new
      // series land in.
      const manga = req.query.manga === '1';
      const seriesLib = Number(req.query.seriesId) ? getSeriesById(db, Number(req.query.seriesId))?.library_id : null;
      const libraryId = Number(req.query.libraryId) || seriesLib || (manga ? listLibraries(db).find((l) => l.type === 'manga')?.id : null) || defaultLibrary(db)?.id || null;
      const results = await cvSearch(String(req.query.q || ''), { manga, libraryId });
      // Flag results already in the collection so the picker can gray them out
      // and link straight to the existing series (not just say so after an add).
      if (Array.isArray(results)) for (const v of results) {
        const owned = v.id != null ? getSeriesByCvId(db, v.id) : null;
        if (owned) { v.inLibrary = true; v.seriesId = owned.id; }
      }
      res.json(results);
    } catch (e) { res.status(502).json({ error: String(e?.message || e) }); }
  });
  // One volume by id — used when a ComicVine URL/id is pasted into the picker.
  app.get('/api/cv/volume/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
      const v = await cvVolumeInfo(id);
      // Same in-collection flag the search results carry, so a pasted id that's
      // already owned links to the existing series instead of offering an add.
      const owned = getSeriesByCvId(db, id);
      if (owned) { v.inLibrary = true; v.seriesId = owned.id; }
      res.json(v);
    } catch (e) { res.status(502).json({ error: String(e?.message || e) }); }
  });
  app.post('/api/collection/add-cv', async (req, res) => {
    const comicvineId = Number(req.body?.comicvineId);
    if (!comicvineId) return res.status(400).json({ error: 'a metadata record id is required' });
    // The issues that prompted this add, when the caller knows them (a list
    // row, a release, a CBL entry) — with the "only requested" setting on,
    // download-on-add is scoped to these instead of the whole volume.
    const wanted = Array.isArray(req.body?.cvIssueIds) ? req.body.cvIssueIds.map(Number).filter(Boolean) : [];
    const onlyRequested = config.addDownloadOnlyRequested === true && wanted.length > 0;
    try {
      // "For these issues": the series arrives unmonitored with just those
      // issues picked, so automation keeps after exactly what was asked for.
      // Otherwise it gets the "Monitor added series" default. An existing
      // series keeps whatever policy it has; the picks still land.
      // Fetch through the destination library's metadata sources.
      const destLibrary = Number(req.body?.libraryId) || (req.body?.manga ? listLibraries(db).find((l) => l.type === 'manga')?.id : null) || defaultLibrary(db)?.id || null;
      const r = await addFromCv(comicvineId, { ...(onlyRequested ? { monitor: 'none' } : {}), libraryId: destLibrary });
      if (onlyRequested && r?.seriesId != null) {
        setIssueWants(db, r.seriesId, wanted, true, { reason: String(req.body?.reason || 'requested').slice(0, 64), userId: req.user.id });
        r.picked = wanted.length;
      }
      // Adding into a library files it there too. A manga-lane add resolves its
      // destination itself: the first manga library, created on first use — no
      // chicken-and-egg where searching manga requires a library to exist.
      if (r?.seriesId != null) {
        try {
          if (req.body?.manga) {
            let lib = listLibraries(db).find((l) => l.type === 'manga');
            if (!lib) { lib = { id: createLibrary(db, { name: 'Manga', type: 'manga' }) }; r.createdLibrary = 'Manga'; }
            assignSeriesLibrary(db, r.seriesId, lib.id);
          } else if (req.body?.libraryId) {
            assignSeriesLibrary(db, r.seriesId, Number(req.body.libraryId));
          }
        } catch { /* library gone — boot migration re-homes */ }
      }
      // Adding implies personal interest: the adder follows it automatically
      // (the add itself sets the global monitor flag for automation).
      if (r?.seriesId != null) setUserFollow(db, req.user.id, r.seriesId, true);
      // Adding implies wanting: queue what the series' policy (and picks)
      // want right away — every missing issue under 'all', only the newest
      // under 'new', just the requested issues for a "for these issues" add,
      // nothing under 'none'. Runs only under the ADDER's own download
      // permission (a role that may reshape the library but not download gets
      // the add, nothing more), and only while the autoDownloadOnAdd setting
      // is on. With ZERO enabled sources, queueing would just manufacture a
      // wall of failed items — skip it and tell the client why (r.noSources).
      const anySource = (listSources ? listSources() : []).length > 0;
      if (!anySource) r.noSources = true;
      if (config.autoDownloadOnAdd !== false && r.seriesId && anySource
          && users.roleGrants(db, req.user.role, 'downloads.grab', permCatalog)) {
        const missing = db.prepare(`
          SELECT ci.comicvine_id, ci.issue_number, ci.name FROM wanted_issues w
          JOIN cv_issues ci ON ci.comicvine_id = w.cv_issue_id WHERE w.series_id = ?
        `).all(r.seriesId);
        const ids = missing.map((ci) => ensureCvIssueRow(db, {
          seriesId: r.seriesId, cvIssueId: ci.comicvine_id, number: ci.issue_number, title: ci.name,
        }));
        if (ids.length) { queueIssues(db, ids); startDownloads(); }
        r.queued = ids.length;
        r.scope = onlyRequested ? 'requested' : 'policy';
      }
      res.json(r);
    } catch (e) {
      // Surface add failures in the server log — "fetch failed" style errors
      // are otherwise invisible to the operator (client toast only).
      logWarn(`add-cv failed for volume ${comicvineId}: ${e?.message || e}${e?.cause ? ` (${e.cause.code || e.cause.message || e.cause})` : ''}`, 'metadata');
      res.status(502).json({ error: String(e?.message || e) });
    }
  });
  app.post('/api/collection/:id/cv', async (req, res) => {
    const comicvineId = Number(req.body?.comicvineId);
    if (!comicvineId) return res.status(400).json({ error: 'a metadata record id is required' });
    try { res.json(await cvSetManual(Number(req.params.id), comicvineId)); }
    catch (e) { res.status(502).json({ error: String(e?.message || e) }); }
  });

  app.post('/api/queue/cancel/:id', (req, res) => { res.json({ cancelled: cancelIssue(db, Number(req.params.id)) }); });

  app.post('/api/redownload', async (req, res) => {
    const ids = Array.isArray(req.body.issueIds) ? req.body.issueIds.map(Number) : [];
    await prepareRedownload(ids); // reset status to pending (old files stay until replaced)
    queueIssues(db, ids);
    startDownloads(ids);
    res.json({ queued: ids.length });
  });

  app.post('/api/retry-failed', (req, res) => {
    const requeued = requeueFailed(db, null, { restricted: canRestricted(req) });
    if (requeued) startDownloads();
    res.json({ requeued });
  });
  // Retry ONE failed item (the queue row's Retry button).
  app.post('/api/queue/retry/:id', (req, res) => {
    const requeued = requeueFailed(db, Number(req.params.id));
    if (requeued) startDownloads();
    res.json({ requeued });
  });

  app.post('/api/clear-failed', (req, res) => res.json({ cleared: clearFailed(db, { restricted: canRestricted(req) }) }));

  app.get('/api/settings', (req, res) => {
    res.json(getSettings());
  });

  app.post('/api/settings', (req, res) => {
    res.json(saveSettings(req.body || {}));
  });

  // Probe a Newznab indexer without saving it (used by the indexer modal's Test).
  app.post('/api/indexers/test', async (req, res) => {
    const { url, apiKey, name } = req.body || {};
    if (!url) return res.status(400).json({ ok: false, message: 'A URL is required.' });
    try {
      const result = await testIndexer({ name, url: String(url).replace(/\/+$/, ''), apiKey: apiKey || '' });
      res.json(result);
    } catch (e) {
      res.json({ ok: false, message: String(e?.message || e) });
    }
  });

  // Ping the download client (SABnzbd/NZBGet) without grabbing anything.
  app.post('/api/clients/test', async (req, res) => {
    try {
      res.json(await testClient(req.body || {}));
    } catch (e) {
      res.json({ ok: false, message: String(e?.message || e) });
    }
  });

  // Probe a Torznab indexer without saving it (the torrent indexer modal's Test).
  app.post('/api/torznab/test', async (req, res) => {
    const { url, apiKey, name } = req.body || {};
    if (!url) return res.status(400).json({ ok: false, message: 'A URL is required.' });
    try {
      res.json(await testTorznabIndexer({ name, url: String(url).replace(/\/+$/, ''), apiKey: apiKey || '' }));
    } catch (e) {
      res.json({ ok: false, message: String(e?.message || e) });
    }
  });

  // Ping the configured torrent client without adding anything.
  app.post('/api/torrent-client/test', async (req, res) => {
    try {
      res.json(await testTorrentClient(req.body || {}));
    } catch (e) {
      res.json({ ok: false, message: String(e?.message || e) });
    }
  });


  // Plugin-contributed routes (e.g. a private catalog source's crawl/status
  // endpoints), mounted after core routes and before the SPA fallback.
  // The rules above read the address; this is what the route that really answers
  // asked for, when its address also fits another rule.
  const mayUseRoute = (access) => (req, res, next) => {
    if (access === 'public') return next();
    if (!req.user) return res.status(401).json({ error: 'authentication required' });
    const need = TIER_PERMS[access] || access;
    if (need === 'authed' || users.roleGrants(db, req.user.role, need, permCatalog)) return next();
    res.status(403).json({ error: `your role doesn't include the permission: ${permCatalog.get(need)?.label || need}` });
  };
  for (const r of pluginRoutes) {
    if (typeof app[r.method] === 'function') app[r.method](r.path, mayUseRoute(r.access || (r.method === 'get' ? 'viewer' : 'trusted')), r.handler);
  }

  // Client-side routes (History API): serve the app shell for any non-API,
  // non-file GET so deep links like /volume/482 and /settings work on refresh.
  app.get(/^(?!\/api\/).*/, async (req, res, next) => {
    if (req.method !== 'GET' || req.path.includes('.')) return next();
    const html = await shellHtml(req);
    if (html == null) {
      return res.status(503).type('text/plain')
        .send('BackIssue UI is not built yet.\n\nRun:  npm run build\n\nthen reload. (The API is up — this only affects the web UI.)');
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(html);
  });

  // Error backstop. Express 5 forwards REJECTED PROMISES from async handlers
  // here automatically — so a route that throws returns a clean 500 JSON instead
  // of hanging the request forever (which is what Express 4 did).
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    // A malformed JSON body is the CLIENT's fault → 400, and not worth a
    // scary error log (it's reachable pre-auth with any garbage payload).
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return res.status(400).json({ error: 'invalid JSON body' });
    }
    // An oversized body (past express.json's 1mb cap) is also a 4xx.
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({ error: 'request body too large' });
    }
    console.error(`API error ${req.method} ${req.path}:`, err?.message || err);
    res.status(500).json({ error: String(err?.message || err) });
  });

  return app;
}
