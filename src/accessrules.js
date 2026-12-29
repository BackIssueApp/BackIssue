// Helpers for "may this account do or see that": which plugin route a request
// reaches, which search results may be grabbed, and which server folders a
// response may name.
import path from 'node:path';
import crypto from 'node:crypto';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A route path as Express 5 reads it, as a regular expression that matches at
 *  least everything Express would: :name, *name, :"quoted" and {optional}.
 *  `prefix`: a mounted handler (use), which also answers below its path. */
export function routePattern(p, prefix = false) {
  if (p instanceof RegExp) return new RegExp(p.source, p.flags.includes('i') ? p.flags : `${p.flags}i`);
  const src = String(p);
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\' && i + 1 < src.length) { out += escapeRe(src[++i].toLowerCase()); continue; }
    if (c === '{') { out += '(?:'; continue; }
    if (c === '}') { out += ')?'; continue; }
    const name = (c === ':' || c === '*') && /^(?:[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*|"(?:\\.|[^"])*")/u.exec(src.slice(i + 1));
    if (name) { out += c === ':' ? '[^/]+' : '.+'; i += name[0].length; continue; }
    out += escapeRe(c.toLowerCase());
  }
  return new RegExp(prefix ? `^${out.replace(/\/$/, '')}(?:/.*)?$` : `^${out}/?$`, 'i');
}

/** routes: [{ method, path, access }] → (method, path) => access | null */
export function routeAccess(routes) {
  const table = routes.flatMap((r) => (Array.isArray(r.path) ? r.path : [r.path]).map((p) => ({
    method: r.method, access: r.access || (r.method === 'get' ? 'viewer' : 'trusted'), re: routePattern(p, r.method === 'use'),
  })));
  return (method, p) => {
    const m = String(method).toLowerCase();
    // Express answers HEAD with the GET route.
    return table.find((r) => (r.method === m || r.method === 'all' || r.method === 'use' || (m === 'head' && r.method === 'get')) && (r.re.lastIndex = 0, r.re.test(p)))?.access ?? null;
  };
}

// ---- search results that may be grabbed ----
// A result carries the address the server will fetch, so what comes back from
// the browser is only a claim: the server grabs its own copy of the result.
const KEEP_RESULTS = 5000, KEEP_MS = 6 * 60 * 60 * 1000;
export function resultMemory({ now = Date.now } = {}) {
  const seen = new Map(); // rid → { at, result }
  return {
    /** Give every result an id and remember it. */
    remember(results) {
      const run = crypto.randomBytes(9).toString('base64url');
      return (results || []).map((r, i) => {
        const result = { ...r, rid: `${r.source}:${i}:${run}` };
        seen.set(result.rid, { at: now(), result });
        if (seen.size > KEEP_RESULTS) seen.delete(seen.keys().next().value);
        return result;
      });
    },
    recall(claim) {
      const hit = seen.get(String(claim?.rid || ''));
      return hit && now() - hit.at < KEEP_MS ? { ...hit.result } : null;
    },
  };
}

// ---- folders on the server ----
const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
/** The library folder `p` lies in (or is), or null. */
export function rootOf(p, roots) {
  if (!p || !path.isAbsolute(String(p))) return null;
  const full = path.resolve(String(p));
  return roots.find((r) => {
    const root = path.resolve(r);
    const rel = path.relative(fold(root), fold(full));
    return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
  }) ?? null;
}

const PATH_KEYS = new Set(['path', 'file_path', 'filePath', 'dir', 'location', 'defaultLocation', 'root_folder', 'rootFolder']);
/** The same reply without where the library sits on the server: a path keeps
 *  the part below its library folder (that is what tells two files apart). */
export function withoutServerPaths(value, roots, key = '') {
  if (Array.isArray(value)) return value.map((v) => withoutServerPaths(v, roots, key));
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutServerPaths(v, roots, k)]));
  }
  // A series imported from a folder has that folder for an address.
  if (key === 'url' && /^local:/.test(value)) return `local:${withoutServerPaths(value.slice(6), roots, 'path')}`;
  if (typeof value === 'string' && /^(error|reason|message)$/i.test(key)) {
    // A disk error names the file it was about.
    return roots.reduce((s, r) => { const at = path.resolve(r); return s.split(at + path.sep).join('').split(at).join(''); }, value);
  }
  if (typeof value !== 'string' || !PATH_KEYS.has(key)) return value;
  if (/^root_?folder$/i.test(key)) return '';
  if (!path.isAbsolute(value)) return value;
  const root = rootOf(value, roots);
  return root ? path.relative(path.resolve(root), path.resolve(value)).split(path.sep).join('/') : path.basename(value);
}
