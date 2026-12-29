import path from 'node:path';
import fs from 'node:fs/promises';
import config from './config.js';
import { seriesFolderFromPattern } from './naming.js';

// Root folders where comics live on disk (Radarr-style), newline/comma separated.
export function parseRootFolders(text) {
  return String(text || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
}

// Map a path a download client reports (on ITS filesystem) onto the path this
// app reads it at (e.g. over SMB) — Mylar-style drop-dir remap. THE one remap
// implementation, shared by every deferred-source client (SABnzbd/NZBGet,
// qBittorrent, …). No prefix match (or no mapping configured) → unchanged.
export function remapClientPath(p, remotePrefix, localPrefix) {
  if (!p) return null;
  if (remotePrefix && localPrefix) {
    // Match on a folder boundary: "/data/torrents" covers "/data/torrents/x",
    // never the sibling "/data/torrents-old/x".
    const remote = remotePrefix.replace(/[\\/]+$/, '');
    const next = p.charAt(remote.length);
    if (p.startsWith(remote) && (next === '' || next === '/' || next === '\\' || remote === '')) {
      return (localPrefix.replace(/[\\/]+$/, '') + p.slice(remote.length)).replace(/\\/g, '/');
    }
  }
  return p;
}

// Are two file names the same name, one of them mangled on the way? Equal but
// for punctuation, accents or composition; or one is the other's UTF-8 read as
// Latin-1 ("BlÃ¼dwire"); or its non-ASCII letters were dropped or replaced
// ("Bldwire", "Bl?dwire", "Bl__dwire"). Every ASCII letter and digit has to agree.
const plain = (n) => String(n).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const foreign = (n) => /[^\x00-\x7f\ufffd]/.test(n);
// The numbers a name states: "1.1" is not "11", nor "-1" the same as "1".
const numbers = (n) => (String(n).replace(/\.(cbz|cbr|pdf|zip|rar|epub)$/i, '').match(/(?<![\p{L}\p{N}])-\d[\d.]*|\d+(?:\.\d+)*/gu) || []).map((x) => x.replace(/\.$/, '')).join(' ');
const misread = (n) => Buffer.from(String(n), 'utf8').toString('latin1');
function sameName(a, b) {
  if (misread(a) === b || misread(b) === a) return true;
  if (numbers(a) !== numbers(b)) return false;
  if (plain(a) === plain(b) && plain(a)) return true;
  if (foreign(a) === foreign(b)) return false;
  const [real, lossy] = (foreign(a) ? [a, b] : [b, a]).map((n) => String(n).normalize('NFC').toLowerCase());
  if ((path.parse(real).name.match(/[a-z]/g) || []).length < 2) return false; // too little left to go by
  const re = [...real.matchAll(/([a-z0-9])|[^a-z0-9]+/g)].map((m) => m[1] || `[^a-z0-9]{0,${m[0].length * 4}}`).join('');
  return new RegExp(`^${re}$`).test(lossy);
}
const missing = (e) => e?.code === 'ENOENT' || e?.code === 'ENOTDIR' || e?.code === 'EINVAL';

/** Where a finished download really is, given the path its client reported.
 *  A name with non-ASCII letters can come back mangled across a mount. The
 *  entry is still there under its real name, so take the ONE sibling that is
 *  the same name (sameName), or the folder itself when it is named after the
 *  job. Never the rest of a shared folder: that is other jobs' downloads. Null
 *  when it can't be told, or when the path is there but can't be read. */
export async function findReportedPath(reported, jobName = null) {
  if (!reported) return null;
  try { await fs.stat(reported); return reported; } catch (e) { if (!missing(e)) return null; }
  const parent = path.dirname(reported);
  const base = path.basename(reported);
  const names = await fs.readdir(parent).catch(() => []);
  const twins = names.filter((n) => sameName(n, base));
  if (twins.length) return twins.length === 1 ? path.join(parent, twins[0]) : null;
  const job = plain(jobName || '');
  return job.length >= 4 && plain(path.basename(parent)) === job && numbers(path.basename(parent)) === numbers(jobName) ? parent : null;
}

// Make one path segment safe for a folder name (strip characters illegal on
// Windows/SMB, collapse whitespace). Not for full paths — one segment only.
export function safeSegment(s) {
  return String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// The on-disk folder (relative to a root) for a comic, from the admin's folder
// pattern — blank falls back to the built-in "Publisher/Title (Year)" default.
export function seriesFolderName(series, pattern = null) {
  // Pattern uses "/" for sub-folders; return OS-native separators.
  return seriesFolderFromPattern(series, pattern || config.folderPattern).split('/').join(path.sep);
}

// Prefer ComicVine's clean name/publisher/start-year over the (possibly
// ongoing-marked) source title when the comic is CV-matched.
function cvEnriched(db, series) {
  if (!series.cv_id) return series;
  const cv = db.prepare('SELECT name, publisher, start_year FROM cv_series WHERE comicvine_id=?').get(series.cv_id);
  if (!cv) return series;
  return { ...series, title: cv.name || series.title, publisher: cv.publisher || series.publisher, year: cv.start_year || series.year };
}

// Root folders where comics are organized as Publisher/Title (Year).
function effectiveRoots() {
  return parseRootFolders(config.rootFolders);
}

// The effective on-disk folder for a comic:
//   1. an explicit series.path, if set
//   2. else the folder its existing files live in (most-common valid-file dir)
//   3. else a root folder (or the library folder) + "Publisher/Title (Year)"
//   4. else the global downloads folder + title (legacy last resort)
export function resolveSeriesDir(db, series) {
  if (series.path) return series.path;
  const row = db.prepare(
    'SELECT dir, COUNT(*) n FROM library_files WHERE series_id=? AND valid=1 AND dir IS NOT NULL GROUP BY dir ORDER BY n DESC LIMIT 1'
  ).get(series.id);
  if (row && row.dir) return row.dir;
  const s = cvEnriched(db, series);
  // A series in an explicit library files under THAT library's root folder
  // (when it has one) — e.g. manga lands in the manga root, not the default —
  // using the library's own folder pattern when set (manga trees often skip
  // the publisher level).
  if (series.library_id) {
    const lib = db.prepare('SELECT root_folder, folder_pattern FROM libraries WHERE id=?').get(series.library_id);
    // First folder = the library's default filing target (extras are scan-only).
    const first = String(lib?.root_folder || '').split(/[\n,]+/).map((x) => x.trim()).find(Boolean);
    if (first) return path.join(first, seriesFolderName(s, lib.folder_pattern));
  }
  const roots = effectiveRoots();
  if (roots[0]) return path.join(roots[0], seriesFolderName(s));
  return path.join(config.downloadsDir, safeSegment(s.title));
}

// Where a comic's folder WOULD go under the configured root (ignoring existing
// files) — used to preview/pin a fresh location.
export function defaultRootedDir(db, series) {
  const roots = effectiveRoots();
  return roots[0] ? path.join(roots[0], seriesFolderName(cvEnriched(db, series))) : null;
}
