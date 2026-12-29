// User accounts, sessions, and roles.
//
// Roles (strictly ordered): viewer < trusted < admin.
//   viewer  — browse and read only (the default for signups): no searching,
//             downloading, or queue actions
//   trusted — everything viewer has + search & download + library mutations
//             (add/remove volumes, scan, tag, import, matching…)
//   admin   — everything + settings, users, plugins, jobs/tools/logs
//
// Passwords are scrypt (node:crypto, no dependency); sessions are opaque
// random tokens stored HASHED (a leaked DB can't impersonate anyone), sent as
// an HttpOnly cookie. HTTP Basic is still accepted and verified against the
// users table so scripts and tools keep working.
import crypto from 'node:crypto';
import { promisify } from 'node:util';

export const ROLES = ['viewer', 'trusted', 'admin'];

// ---- permissions ------------------------------------------------------------
// Every gated action maps to a named permission. The three built-in roles grant
// by TIER (viewer-tier perms for viewer, +trusted-tier for trusted, everything
// for admin) — so new permissions, including plugin-registered ones, slot into
// the built-ins automatically. Custom roles hold an explicit permission list.
export const TIERS = ['viewer', 'trusted', 'admin'];
const tierRank = (t) => TIERS.indexOf(t);

export const CORE_PERMISSIONS = [
  { key: 'library.view', label: 'Browse the library', description: 'See series, issues, releases, and the queue', tier: 'viewer', category: 'Library' },
  { key: 'downloads.grab', label: 'Search & download', description: 'Search sources, queue downloads, cancel queued items', tier: 'trusted', category: 'Library' },
  { key: 'library.manage', label: 'Manage the library', description: 'Add/remove volumes and issues, scan, tag, import, fix matches', tier: 'trusted', category: 'Library' },
  { key: 'library.restricted', label: 'View mature content', description: 'See and read series flagged as mature/restricted (hidden from roles without this)', tier: 'trusted', category: 'Library' },
  { key: 'lists.share', label: 'Share reading lists', description: 'Publish your reading lists and story arcs so every user can see them', tier: 'trusted', category: 'Library' },
  { key: 'settings.manage', label: 'Settings & indexers', description: 'Change app settings, indexers, and run connection tests', tier: 'admin', category: 'System' },
  { key: 'users.manage', label: 'Users & roles', description: 'Create and manage accounts, roles, and permissions. Whoever has this can also make themselves an administrator.', tier: 'admin', category: 'System' },
  { key: 'plugins.manage', label: 'Plugins & restart', description: 'Enable/disable plugins and restart the app', tier: 'admin', category: 'System' },
  { key: 'system.jobs', label: 'Jobs & tools', description: 'Run jobs, schedules, and library maintenance tools', tier: 'admin', category: 'System' },
  { key: 'system.logs', label: 'Logs', description: 'View and clear application logs', tier: 'admin', category: 'System' },
];

// N=2^15 (double the old 2^14) — a stronger work factor while staying fast
// enough for interactive login. maxmem must be raised or scryptSync throws
// (memory ≈ 128·N·r = 32MB here). The N is stored per-hash, so existing
// 2^14 hashes keep verifying and re-hash to 2^15 on the next password change.
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };
const SESSION_DAYS = 30;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT.keylen,
    { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  try {
    const [algo, N, r, p, saltHex, hashHex] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const hash = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), hashHex.length / 2, {
      N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
    });
    return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
  } catch {
    return false;
  }
}

// The async form runs scrypt on the libuv pool, so a login (or a spray of them)
// never holds the event loop for the ~50–100 ms each hash costs.
const scryptAsync = promisify(crypto.scrypt);
export async function verifyPasswordAsync(password, stored) {
  try {
    const [algo, N, r, p, saltHex, hashHex] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const hash = await scryptAsync(String(password), Buffer.from(saltHex, 'hex'), hashHex.length / 2, {
      N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
    });
    return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
  } catch {
    return false;
  }
}

// A real hash to verify against when the username doesn't exist, so a miss
// costs the same as a wrong password. Made once, not per attempt.
let padHash = null;
const timingPad = () => (padHash ||= hashPassword('timing-pad'));

const tokenHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

export function initUserTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'viewer',
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      expires_at TEXT NOT NULL,
      last_seen TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS roles (
      name TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      tier TEXT,                -- built-in roles: grant every permission at/below this tier
      permissions TEXT,         -- custom roles: JSON array of permission keys
      builtin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    );
  `);
  db.prepare(`INSERT OR IGNORE INTO roles (name, label, tier, builtin) VALUES
    ('viewer', 'Viewer', 'viewer', 1),
    ('trusted', 'Trusted', 'trusted', 1),
    ('admin', 'Admin', 'admin', 1)`).run();
  // External identities (OIDC/SSO): map a verified (provider, subject) to a
  // local user so external logins land on a stable account. email is added to
  // users for linking-by-email and display. ALTER is idempotent-guarded since
  // CREATE TABLE IF NOT EXISTS can't add a column to an existing table.
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('email')) db.exec('ALTER TABLE users ADD COLUMN email TEXT');
  // 1 when a sign-in provider vouched for the address, 0 when the account typed
  // it in, NULL when that is not known (an address from before this column).
  // The column is added at the end, together with what goes with it.
  const firstVerified = !userCols.includes('email_verified');
  // Per-user "hide mature content": when set, restricted/mature series are hidden
  // for this user EVEN IF their role could see them (library.restricted). A
  // personal preference on top of the role gate — see canRestricted in server.js.
  if (!userCols.includes('hide_mature')) db.exec('ALTER TABLE users ADD COLUMN hide_mature INTEGER NOT NULL DEFAULT 0');
  // Per-user UI language (a BCP 47 tag such as 'fr' or 'pt-BR'); NULL means
  // follow the browser. Read by the web shell, the API and the mobile apps.
  if (!userCols.includes('lang')) db.exec('ALTER TABLE users ADD COLUMN lang TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_identities (
      provider TEXT NOT NULL,
      subject TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      PRIMARY KEY (provider, subject)
    );
    CREATE INDEX IF NOT EXISTS idx_extid_user ON external_identities(user_id);
    -- Personal API keys for third-party clients (one per user — the PK).
    -- Only the hash is stored; the raw key is shown once at generation. The
    -- prefix (first chars) is kept so the UI can say WHICH key exists.
    CREATE TABLE IF NOT EXISTS api_keys (
      user_id INTEGER PRIMARY KEY,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      last_used TEXT
    );
  `);
  // Links left by accounts that were deleted: each sign-in through one made
  // another new account.
  db.exec('DELETE FROM external_identities WHERE user_id NOT IN (SELECT id FROM users)');
  // Accounts linked to a provider before linking ended the old ways in: they
  // end now, with whatever was opened through them since (which can't be told
  // apart), so these accounts sign in once more. Administrators keep theirs. One
  // transaction with the new column: cut short, it all runs at the next start.
  if (firstVerified) {
    db.transaction(() => {
      db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER DEFAULT 0');
      db.exec('UPDATE users SET email_verified=NULL WHERE email IS NOT NULL');
      const linked = db.prepare("SELECT id FROM users WHERE role != 'admin' AND id IN (SELECT user_id FROM external_identities)").all();
      const none = linked.length ? unusablePassword() : null;
      for (const { id } of linked) {
        db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(none, id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        db.prepare('DELETE FROM api_keys WHERE user_id=?').run(id);
      }
      // Several linked providers may be several people: one was linked by an
      // address nobody had checked. The next sign-in settles whose account it is
      // (see settleLinks). Administrators' too, but their password stays.
      for (const { user_id: id } of db.prepare('SELECT user_id FROM external_identities GROUP BY user_id HAVING COUNT(*) > 1').all()) {
        db.prepare('UPDATE users SET email_verified=NULL WHERE id=?').run(id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        db.prepare('DELETE FROM api_keys WHERE user_id=?').run(id);
      }
    })();
  }
  clearRoleCache();
}

// ---- external identities (SSO/OIDC) ----------------------------------------
// Sanitize an arbitrary display name/email-local-part into a valid username.
function sanitizeUsername(raw) {
  let s = String(raw || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32);
  while (s.length < 2) s += '0';
  return s;
}

export function findUserByEmail(db, email) {
  if (!email) return null;
  return db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE LIMIT 1').get(String(email)) || null;
}

export function findUserByExternalIdentity(db, provider, subject) {
  const row = db.prepare('SELECT user_id FROM external_identities WHERE provider = ? AND subject = ?')
    .get(String(provider), String(subject));
  return row ? getUser(db, row.user_id) : null;
}

// Of the links from before addresses were checked, the newest is good: it vouched
// for the account's address when it was linked. Another one has to do so now.
// Once one has, the rest go, and are linked again when they do too.
function settleLinks(db, user, { provider, subject, email }) {
  const links = db.prepare('SELECT provider, subject FROM external_identities WHERE user_id=? ORDER BY created_at DESC, rowid DESC').all(user.id);
  if (links.length < 2) return;
  const own = db.prepare('SELECT email FROM users WHERE id=?').get(user.id).email;
  const newest = links[0].provider === String(provider) && links[0].subject === String(subject);
  const vouches = email && own && String(email).toLowerCase() === own.toLowerCase();
  if (!vouches && !newest) throw signInOtherWay();
  if (!vouches) return; // nothing settled: the others may still show they belong here
  const drop = db.prepare('DELETE FROM external_identities WHERE provider=? AND subject=?');
  for (const l of links.slice(1)) if (l.provider !== String(provider) || l.subject !== String(subject)) drop.run(l.provider, l.subject);
}
const signInOtherWay = () => new Error('This email address already belongs to an account that signs in another way. Sign in that way once, then try again.');

export function linkExternalIdentity(db, provider, subject, userId) {
  db.prepare(`INSERT INTO external_identities (provider, subject, user_id) VALUES (?, ?, ?)
              ON CONFLICT(provider, subject) DO UPDATE SET user_id = excluded.user_id`)
    .run(String(provider), String(subject), userId);
}

/** Does this account sign in through an external provider (SSO/OIDC, WHMCS, …)?
 *  Such accounts must not hold a local password — their access is governed by
 *  the provider, so a local password would let them keep signing in after the
 *  provider has cut them off (e.g. a lapsed subscription). */
export function hasExternalIdentity(db, id) {
  return !!db.prepare('SELECT 1 FROM external_identities WHERE user_id = ?').get(id);
}

// Random, so nobody can sign in with it.
const unusablePassword = () => hashPassword(crypto.randomBytes(24).toString('hex'));

// Create a user with no usable password — they authenticate via their external
// provider. A unique username is derived from the requested one.
export function createExternalUser(db, { username, email, role = 'viewer' }) {
  if (!roleExists(db, role)) role = 'viewer';
  const pw = unusablePassword();
  const base = sanitizeUsername(username) || 'user';
  let final = base;
  for (let n = 1; db.prepare('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE').get(final); n += 1) {
    final = base.slice(0, 32 - String(n).length) + n; // the number must survive the length limit
  }
  const r = db.prepare('INSERT INTO users (username, password_hash, role, email, email_verified) VALUES (?, ?, ?, ?, ?)')
    .run(final, pw, role, email ? String(email) : null, email ? 1 : 0);
  return getUser(db, r.lastInsertRowid);
}

// Resolve an ALREADY-VERIFIED external identity to a local user: by prior link,
// else by matching email, else auto-provision. Links the identity for next
// time. Callers MUST have verified the identity (e.g. a valid OIDC id_token).
export function resolveExternalUser(db, identity) {
  if (!identity.provider || !identity.subject) throw new Error('external identity requires provider and subject');
  // One transaction: a link must never be saved without what comes with it.
  return db.transaction(() => resolveIdentity(db, identity))();
}
function resolveIdentity(db, { provider, subject, email, name, defaultRole = 'viewer' }) {
  let user = findUserByExternalIdentity(db, provider, subject);
  if (user) {
    if (user.disabled) return user; // settles nothing while it is switched off
    if (db.prepare('SELECT 1 FROM users WHERE id=? AND email_verified IS NULL').get(user.id)) settleLinks(db, user, { provider, subject, email });
    // The provider vouches for this address again: remember that it did.
    if (email) db.prepare('UPDATE users SET email_verified=1 WHERE id=? AND email=? COLLATE NOCASE AND email_verified IS NOT 1').run(user.id, String(email));
    // It names another one, or none: then the account's was typed in.
    db.prepare('UPDATE users SET email_verified=0 WHERE id=? AND email_verified IS NULL AND (SELECT COUNT(*) FROM external_identities WHERE user_id = users.id) < 2').run(user.id);
    return user;
  }
  if (email) {
    const row = findUserByEmail(db, email);
    if (row) {
      if (row.disabled) return getUser(db, row.id); // switched off: no way around it by another provider
      const external = hasExternalIdentity(db, row.id);
      // Not known who entered the address. Signing in the usual way once settles it.
      if (row.email_verified == null && external) throw signInOtherWay();
      // An address the account typed in itself may belong to someone else.
      if (!row.email_verified && external) {
        // Its owner already signs in another way, so this is a different person.
        email = null;
      } else {
        linkExternalIdentity(db, provider, subject, row.id);
        db.prepare('UPDATE users SET email_verified=1 WHERE id=?').run(row.id);
        // From here on the provider decides who gets in, so whoever set the
        // account up can't keep using its old password, sessions or key.
        // Administrators keep theirs, for when the provider is down.
        if (!row.email_verified && row.role !== 'admin') {
          db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(unusablePassword(), row.id);
          db.prepare('DELETE FROM sessions WHERE user_id=?').run(row.id);
          db.prepare('DELETE FROM api_keys WHERE user_id=?').run(row.id);
        }
        return getUser(db, row.id);
      }
    }
  }
  const uname = name || (email ? String(email).split('@')[0] : '') || `${provider}-user`;
  user = createExternalUser(db, { username: uname, email, role: defaultRole });
  linkExternalIdentity(db, provider, subject, user.id);
  return user;
}

// ---- roles ------------------------------------------------------------------
// Role rows are read on every request, so they're cached; any mutation clears
// the cache (single process — no cross-instance invalidation to worry about).
let roleCache = null;
const rolesMap = (db) => {
  if (!roleCache) roleCache = new Map(db.prepare('SELECT * FROM roles').all().map((r) => [r.name, r]));
  return roleCache;
};
export function clearRoleCache() { roleCache = null; }

export function roleExists(db, name) { return rolesMap(db).has(String(name)); }

/** Does `roleName` grant `permKey`? `catalog` maps key → { tier } (core +
 *  plugin-registered). Unknown permissions default to admin-tier — a perm
 *  whose plugin is uninstalled stays locked down rather than leaking open. */
export function roleGrants(db, roleName, permKey, catalog) {
  const role = rolesMap(db).get(String(roleName));
  if (!role) return false;
  if (role.tier) {
    const perm = catalog.get(permKey);
    return tierRank(role.tier) >= tierRank(perm ? perm.tier : 'admin');
  }
  let list = [];
  try { list = JSON.parse(role.permissions || '[]'); } catch { /* treated as none */ }
  return list.includes('*') || list.includes(permKey);
}

/** The resolved permission list for a role — what the client's can() uses.
 *  Built-in admin resolves to ['*'] so future permissions need no re-login. */
export function rolePermissions(db, roleName, catalog) {
  const role = rolesMap(db).get(String(roleName));
  if (!role) return [];
  if (role.tier === 'admin') return ['*'];
  if (role.tier) return [...catalog.values()].filter((p) => tierRank(role.tier) >= tierRank(p.tier)).map((p) => p.key);
  try { return JSON.parse(role.permissions || '[]'); } catch { return []; }
}

export function listRoles(db, catalog) {
  return db.prepare('SELECT name, label, tier, builtin FROM roles ORDER BY builtin DESC, name').all()
    .map((r) => ({
      name: r.name, label: r.label, builtin: !!r.builtin, tier: r.tier || null,
      permissions: rolePermissions(db, r.name, catalog),
      users: db.prepare('SELECT COUNT(*) n FROM users WHERE role=?').get(r.name).n,
    }));
}

const validRoleName = (n) => /^[a-z0-9][a-z0-9_-]{1,31}$/.test(String(n || ''));
const validPermissions = (perms, catalog) => {
  if (!Array.isArray(perms)) return 'permissions must be a list';
  for (const p of perms) if (!catalog.has(p)) return `unknown permission: ${p}`;
  return null;
};

export function createRole(db, { name, label, permissions }, catalog) {
  if (!validRoleName(name)) throw new Error('role name must be 2–32 chars: lowercase letters, digits, _ -');
  if (roleExists(db, name)) throw new Error('that role name is taken');
  const bad = validPermissions(permissions, catalog);
  if (bad) throw new Error(bad);
  db.prepare('INSERT INTO roles (name, label, permissions, builtin) VALUES (?, ?, ?, 0)')
    .run(String(name), String(label || name), JSON.stringify(permissions));
  clearRoleCache();
}

export function updateRole(db, name, { label, permissions }, catalog) {
  const role = rolesMap(db).get(String(name));
  if (!role) throw new Error('no such role');
  if (role.builtin) throw new Error('built-in roles cannot be edited');
  if (permissions !== undefined) {
    const bad = validPermissions(permissions, catalog);
    if (bad) throw new Error(bad);
    db.prepare('UPDATE roles SET permissions=? WHERE name=?').run(JSON.stringify(permissions), name);
  }
  if (label !== undefined) db.prepare('UPDATE roles SET label=? WHERE name=?').run(String(label), name);
  clearRoleCache();
}

export function deleteRole(db, name) {
  const role = rolesMap(db).get(String(name));
  if (!role) throw new Error('no such role');
  if (role.builtin) throw new Error('built-in roles cannot be deleted');
  const inUse = db.prepare('SELECT COUNT(*) n FROM users WHERE role=?').get(name).n;
  if (inUse) throw new Error(`${inUse} account(s) still have this role — reassign them first`);
  db.prepare('DELETE FROM roles WHERE name=?').run(name);
  clearRoleCache();
}

const validUsername = (u) => /^[A-Za-z0-9_.-]{2,32}$/.test(String(u || ''));

export function userCount(db) {
  return db.prepare('SELECT COUNT(*) n FROM users').get().n;
}

export function createUser(db, { username, password, role = 'viewer' }) {
  if (!validUsername(username)) throw new Error('username must be 2–32 chars: letters, digits, _ . -');
  if (String(password || '').length < 8) throw new Error('password must be at least 8 characters');
  if (!roleExists(db, role)) throw new Error('unknown role');
  try {
    const r = db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)')
      .run(String(username), hashPassword(password), role);
    return getUser(db, r.lastInsertRowid);
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new Error('that username is taken');
    throw e;
  }
}

export function getUser(db, id) {
  return db.prepare('SELECT id, username, email, role, disabled, created_at, hide_mature, lang FROM users WHERE id=?').get(id) || null;
}

export function listUsers(db) {
  return db.prepare(`
    SELECT u.id, u.username, u.role, u.disabled, u.created_at,
           (SELECT MAX(last_seen) FROM sessions s WHERE s.user_id = u.id) AS last_seen,
           (SELECT GROUP_CONCAT(DISTINCT provider) FROM external_identities e WHERE e.user_id = u.id) AS providers
      FROM users u ORDER BY u.id`).all()
    // A user linked to an external login (SSO/OIDC, WHMCS, …) carries its
    // provider id(s); a plain local account has none.
    .map((u) => ({ ...u, providers: u.providers ? u.providers.split(',') : [] }));
}

/** One account's own details for the profile page: identity + when they joined,
 *  last activity, and any external-login providers. */
export function userProfile(db, id) {
  const u = db.prepare(`
    SELECT u.id, u.username, u.email, u.role, u.created_at, u.hide_mature, u.lang,
           (SELECT MAX(last_seen) FROM sessions s WHERE s.user_id = u.id) AS last_seen,
           (SELECT GROUP_CONCAT(DISTINCT provider) FROM external_identities e WHERE e.user_id = u.id) AS providers
      FROM users u WHERE u.id = ?`).get(id);
  if (!u) return null;
  return { ...u, hide_mature: !!u.hide_mature, providers: u.providers ? u.providers.split(',') : [] };
}

/** Set a user's personal "hide mature content" preference (self-service). */
export function setHideMature(db, id, on) {
  db.prepare('UPDATE users SET hide_mature=? WHERE id=?').run(on ? 1 : 0, id);
  return !!on;
}

// A language tag: 'fr', 'pt-BR', 'zh-Hant'. Kept strict because the value is
// echoed into the HTML shell.
export const LANG_RE = /^[a-z]{2,3}(-[a-z0-9]{2,8}){0,2}$/i;

/** Set (or clear, with null/'') a user's UI language. Returns the stored value. */
export function setLang(db, id, lang) {
  const v = lang == null || lang === '' ? null : String(lang).trim();
  if (v !== null && !LANG_RE.test(v)) throw new Error('unsupported language');
  db.prepare('UPDATE users SET lang=? WHERE id=?').run(v, id);
  return v;
}

/** Set a user's email (self-service). Blank clears it. Validates format and
 *  guards uniqueness so it stays a reliable key for external-login linking. */
export function updateEmail(db, id, email) {
  const e = String(email || '').trim() || null;
  if (e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error('that doesn’t look like an email address');
  if (e) {
    const other = db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id != ?').get(e, id);
    if (other) throw new Error('that email is already linked to another account');
  }
  db.prepare(`UPDATE users SET email_verified = CASE WHEN email = ? COLLATE NOCASE THEN email_verified
    WHEN email_verified IS NULL AND (SELECT COUNT(*) FROM external_identities WHERE user_id = users.id) > 1 THEN NULL ELSE 0 END, email = ? WHERE id = ?`).run(e, e, id);
  return e;
}

/** Sign out every OTHER session for a user, keeping the one making the request
 *  (identified by its raw token). Returns how many were cleared. */
export function destroyOtherSessions(db, userId, keepToken) {
  const keep = keepToken ? tokenHash(keepToken) : '';
  return db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, keep).changes;
}

/** Credentials → user row (with hash timing regardless of user existence). */
export function verifyCredentials(db, username, password) {
  const row = db.prepare('SELECT * FROM users WHERE username=?').get(String(username || ''));
  const ok = verifyPassword(password, row?.password_hash || timingPad());
  return credentialUser(row, ok);
}
export async function verifyCredentialsAsync(db, username, password) {
  const row = db.prepare('SELECT * FROM users WHERE username=?').get(String(username || ''));
  const ok = await verifyPasswordAsync(password, row?.password_hash || timingPad());
  // The account can have changed while the check ran.
  const now = ok && row ? db.prepare('SELECT * FROM users WHERE id=?').get(row.id) : null;
  return credentialUser(now, now?.password_hash === row?.password_hash);
}
function credentialUser(row, ok) {
  if (!ok || !row || row.disabled) return null;
  // Same shape as sessionUser: hide_mature and lang ride every request's user,
  // so password Basic (OPDS apps) honors the account's mature-content switch.
  return { id: row.id, username: row.username, role: row.role, disabled: row.disabled, hide_mature: row.hide_mature, lang: row.lang };
}

export function setPassword(db, id, password) {
  // An externally-provisioned account (WHMCS/SSO) must never gain a local
  // password: it would let them bypass the provider's own access control and
  // keep signing in after the provider stopped vouching for them. The single
  // choke point for BOTH self-service change-password and admin set-password.
  if (hasExternalIdentity(db, id)) {
    throw new Error('this account signs in through an external service — it can’t have a local password');
  }
  if (String(password || '').length < 8) throw new Error('password must be at least 8 characters');
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(password), id);
  // password change invalidates every session except none — callers decide;
  // safest default is to revoke all of the user's sessions.
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
}

export function setRole(db, id, role) {
  if (!roleExists(db, role)) throw new Error('unknown role');
  db.prepare('UPDATE users SET role=? WHERE id=?').run(role, id);
}

export function setDisabled(db, id, disabled) {
  db.prepare('UPDATE users SET disabled=? WHERE id=?').run(disabled ? 1 : 0, id);
  if (disabled) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
}

export function deleteUser(db, id) {
  db.transaction(() => {
    for (const t of ['sessions', 'api_keys', 'external_identities', 'user_follows']) {
      try { db.prepare(`DELETE FROM ${t} WHERE user_id=?`).run(id); }
      catch (e) { if (!/no such table/.test(String(e?.message))) throw e; }
    }
    db.prepare('DELETE FROM users WHERE id=?').run(id);
  })();
}

// ---- API keys ---------------------------------------------------------------
// A personal credential for third-party clients (reader apps, scripts, …).
// One key per user; requests made with it act AS that user, so the existing
// role/permission checks clamp what the key can reach. Independent of the
// password: changing the password keeps the key, regenerating the key replaces
// it (the old one stops working immediately).

/** Generate (or regenerate) the user's API key. Returns the RAW key — the only
 *  time it's available; only its hash is stored. */
export function createApiKey(db, userId) {
  const key = 'bi_' + crypto.randomBytes(20).toString('hex');
  db.prepare(`INSERT INTO api_keys (user_id, key_hash, prefix) VALUES (?, ?, ?)
              ON CONFLICT(user_id) DO UPDATE SET key_hash=excluded.key_hash,
                prefix=excluded.prefix,
                created_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'), last_used=NULL`)
    .run(userId, tokenHash(key), key.slice(0, 8));
  return key;
}

/** API key → user row (same shape as sessionUser), or null. Disabled accounts'
 *  keys don't resolve. Stamps last_used. */
export function apiKeyUser(db, key) {
  if (!key || !String(key).startsWith('bi_')) return null;
  const row = db.prepare(`
    SELECT u.id, u.username, u.role, u.disabled, u.hide_mature, u.lang FROM api_keys k
      JOIN users u ON u.id = k.user_id
     WHERE k.key_hash = ?`).get(tokenHash(key));
  if (!row || row.disabled) return null;
  if (dueStamp(`k:${tokenHash(key)}`)) db.prepare("UPDATE api_keys SET last_used=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE user_id=?").run(row.id);
  return row;
}

// last_seen / last_used are "about when", shown to people: stamping them on
// every request (each cover and page image) cost a write transaction apiece.
// Once a minute per token is plenty.
const STAMP_EVERY_MS = 60_000;
const lastStamped = new Map(); // token key → ms
function dueStamp(key) {
  const now = Date.now();
  if (now - (lastStamped.get(key) || 0) < STAMP_EVERY_MS) return false;
  if (lastStamped.size > 10_000) lastStamped.clear();
  lastStamped.set(key, now);
  return true;
}

/** What the profile UI shows: the key's prefix + timestamps, never the key. */
export function apiKeyInfo(db, userId) {
  return db.prepare('SELECT prefix, created_at, last_used FROM api_keys WHERE user_id=?').get(userId) || null;
}

export function revokeApiKey(db, userId) {
  return db.prepare('DELETE FROM api_keys WHERE user_id=?').run(userId).changes > 0;
}

// ---- sessions -------------------------------------------------------------

export function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  // Stamp last_seen at creation so a brand-new sign-in reads as "seen just now"
  // immediately — otherwise a user who logs in (especially via SSO/WHMCS and
  // lands on a single page) shows as "never signed in" until their next request.
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at, last_seen)
              VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now','+${SESSION_DAYS} days'),
                      strftime('%Y-%m-%dT%H:%M:%SZ','now'))`)
    .run(tokenHash(token), userId);
  return token;
}

export function sessionUser(db, token) {
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.id, u.username, u.role, u.disabled, u.hide_mature, u.lang FROM sessions s
      JOIN users u ON u.id = s.user_id
     WHERE s.token_hash=? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%SZ','now')`)
    .get(tokenHash(token));
  if (!row || row.disabled) return null;
  const h = tokenHash(token);
  if (dueStamp(`s:${h}`)) db.prepare("UPDATE sessions SET last_seen=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE token_hash=?").run(h);
  return row;
}

export function destroySession(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(token));
}

export function pruneSessions(db) {
  db.prepare("DELETE FROM sessions WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%SZ','now')").run();
}

// ---- login throttling --------------------------------------------------
// Brute-force protection for login/register/Basic: after 5 consecutive
// failures per (ip, username) the key locks for 30s, doubling per further
// failure up to 15 minutes. A success clears the key. In-memory by design —
// a restart forgiving locks is fine; a DB table would just be a new disk
// write on every wrong password.
const AUTH_FAILS = new Map(); // key → { n, until }
// 5-minute cap (was 15) to bound any account-lockout-DoS window when the app
// sits behind a proxy that shares one client IP. Set `trustProxy` so req.ip
// is the real client and each attacker only throttles their own bucket.
const LOCK_AFTER = 5, LOCK_BASE_MS = 30_000, LOCK_MAX_MS = 5 * 60_000;

/** Seconds until this key may try again (0 = not locked). */
export function authBlockedFor(key) {
  const e = AUTH_FAILS.get(key);
  if (!e) return 0;
  const left = Math.ceil((e.until - Date.now()) / 1000);
  return left > 0 ? left : 0;
}
// `after`: failures before the lock starts. `forgetAfterMs`: a bucket that has
// been quiet this long starts over (used for the per-address bucket, which a
// success never clears).
export function authFailed(key, { after = LOCK_AFTER, forgetAfterMs = null } = {}) {
  let e = AUTH_FAILS.get(key) || { n: 0, until: 0, last: 0 };
  if (forgetAfterMs && Date.now() - (e.last || 0) > forgetAfterMs) e = { n: 0, until: 0, last: 0 };
  e.n++;
  e.last = Date.now();
  if (e.n >= after) {
    e.until = Date.now() + Math.min(LOCK_MAX_MS, LOCK_BASE_MS * 2 ** (e.n - after));
  }
  AUTH_FAILS.delete(key); AUTH_FAILS.set(key, e); // most recent failure last
  if (AUTH_FAILS.size > MAX_FAIL_KEYS) forgetOldFailures();
}
// Memory backstop under a spray of made-up names. Keys that are not locked go
// first, oldest first; a lock that is still running is only dropped when
// nothing else is left. Emptying the whole table freed every locked name.
const MAX_FAIL_KEYS = 10_000;
function forgetOldFailures() {
  const now = Date.now(), goal = MAX_FAIL_KEYS * 0.9;
  for (const locked of [false, true]) {
    for (const [k, e] of AUTH_FAILS) {
      if (AUTH_FAILS.size <= goal) return;
      if ((e.until > now) === locked) AUTH_FAILS.delete(k);
    }
  }
}
export function authSucceeded(key) { AUTH_FAILS.delete(key); }
export function clearAuthThrottle() { AUTH_FAILS.clear(); } // tests

// One password check costs about 80 ms of CPU and 32 MB. Two at a time leaves
// room for everything else; the rest wait their turn, and past a point are
// turned away (`busy`).
const MAX_WAITING = 200;
function slots(max) {
  let busyNow = 0;
  const waiting = [];
  return async (fn, busy = null) => {
    if (busyNow >= max) {
      if (waiting.length >= MAX_WAITING) return busy;
      await new Promise((resolve) => waiting.push(resolve)); // takes over the slot of whoever finishes
    } else busyNow++;
    try { return await fn(); }
    finally { const next = waiting.shift(); if (next) next(); else busyNow--; }
  };
}
export const withPasswordSlot = slots(2);
// Checks by a sign-in backend (WHMCS, LDAP): these mostly wait for a reply.
export const withProviderSlot = slots(6);

// HTTP Basic sends the password with every request, so a verified pair is
// remembered for a few minutes. Only the account's id and password hash are
// kept: its role, state and preferences are read again on every use, and a
// changed password ends it.
const BASIC_TTL_MS = 5 * 60_000;
const basicCache = new Map(); // key → { id, hash, until }
const basicKey = (username, password) =>
  `${String(username).toLowerCase()}:${crypto.createHash('sha256').update(String(password)).digest('hex')}`;

/** The user a recently verified pair belongs to, without a password check. */
export function basicCached(db, username, password) {
  const key = basicKey(username, password);
  const hit = basicCache.get(key);
  if (!hit) return null;
  const row = hit.until > Date.now() ? db.prepare('SELECT * FROM users WHERE id=?').get(hit.id) : null;
  if (!row || row.disabled || row.password_hash !== hit.hash) { basicCache.delete(key); return null; }
  return credentialUser(row, true);
}
export async function verifyBasic(db, username, password) {
  const hit = basicCached(db, username, password);
  if (hit) return hit;
  const user = await verifyCredentialsAsync(db, username, password);
  if (!user) return null;
  if (basicCache.size >= 500) basicCache.delete(basicCache.keys().next().value);
  // Read in the same turn as the check above, so it is the hash that matched.
  const { password_hash: hash } = db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.id) || {};
  basicCache.set(basicKey(username, password), { id: user.id, hash, until: Date.now() + BASIC_TTL_MS });
  return user;
}
export function clearBasicCache() { basicCache.clear(); }
