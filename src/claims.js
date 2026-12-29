// File names being written right now. Two jobs can choose the same free name at
// the same moment, and a rename replaces what is there; so a name counts as
// taken from the moment it is chosen, not from when the file appears.
import path from 'node:path';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';

const claimed = new Set();
const key = (p) => path.resolve(String(p)).toLowerCase();

export const nameTaken = (p) => claimed.has(key(p)) || existsSync(p);

/** Move a file to a name that must be free. Another program may take the name
 *  after it was checked, and a plain rename would replace its file; a second name
 *  for the same file fails instead (EEXIST). Where the disk can't do that, an
 *  empty file takes the name first. */
export async function moveToFreeName(from, to) {
  try { await fs.link(from, to); }
  catch (e) {
    if (e?.code === 'EEXIST' || e?.code === 'ENOENT') throw e;
    return reserveAndMove(from, to);
  }
  try { await fs.unlink(from); }
  catch (e) { await fs.rm(to, { force: true }).catch(() => {}); throw e; }
}
async function reserveAndMove(from, to) {
  await (await fs.open(to, 'wx')).close();
  try { await fs.rename(from, to); }
  catch (e) { await fs.rm(to, { force: true }).catch(() => {}); throw e; }
}

/** Reserve names (check nameTaken first, with nothing awaited in between).
 *  Returns the function that releases them. */
export function claimNames(...paths) {
  const mine = paths.map(key).filter((k) => !claimed.has(k));
  for (const k of mine) claimed.add(k);
  return () => { for (const k of mine) claimed.delete(k); };
}
