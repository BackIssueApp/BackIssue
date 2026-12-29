// Worker-thread half of the count offloader (see countWorker.js). Opens its
// OWN read-only connection — WAL supports concurrent readers, so the heavy
// chip-count scan runs here without freezing the main thread's synchronous
// better-sqlite3 connection (or the event loop) for ~0.5-1s at 320k series.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';

const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');

// Longer reads that also shape their result in JS. Loaded on first use; which
// library types exist comes along with each call, as plugins only run in the
// main thread.
// One transaction, so that what the main thread changes meanwhile (a series made
// restricted) is seen by all of a job's queries or by none.
const asOne = (fn) => db.transaction(fn)();
const jobs = {
  stats: async (args) => { const { collectionStats } = await import('./stats.js'); return asOne(() => collectionStats(db, {}, args)); },
  collection: async (args) => { const { collectionSeries } = await import('./db.js'); return JSON.stringify(asOne(() => collectionSeries(db, args))); },
};
async function run(job, args, types) {
  const { SERIES_TYPES, SELF_DESCRIBED_TYPES } = await import('./db.js');
  SERIES_TYPES.splice(0, SERIES_TYPES.length, ...types.all);
  SELF_DESCRIBED_TYPES.clear();
  for (const t of types.own) SELF_DESCRIBED_TYPES.add(t);
  return jobs[job](args);
}

parentPort.on('message', async ({ id, sql, params, job, args, types }) => {
  try {
    if (job) return parentPort.postMessage({ id, row: await run(job, args, types) });
    parentPort.postMessage({ id, row: db.prepare(sql).get(params) ?? null });
  } catch (e) {
    parentPort.postMessage({ id, error: String(e?.message || e) });
  }
});
