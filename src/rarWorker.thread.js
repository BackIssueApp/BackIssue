// RAR work for src/rarWorker.js, off the main thread: node-unrar-js decodes
// synchronously in WASM, which held the event loop for seconds on a big .cbr.
import { parentPort } from 'node:worker_threads';
import fs from 'node:fs';
import { toArrayBuffer, rarInfo, rarList, rarSums, rarExtract, rarVerify, rarToCbz } from './rarOps.js';

const read = (path) => toArrayBuffer(fs.readFileSync(path));
const OPS = {
  info: async ({ path }) => ({ result: await rarInfo(read(path)) }),
  list: async ({ path }) => ({ result: await rarList(read(path)) }),
  sums: async ({ path }) => ({ result: await rarSums(read(path)) }),
  verify: async ({ path }) => ({ result: await rarVerify(read(path)) }),
  // Bytes are transferred, not copied.
  async extract({ path, files }) {
    const entries = (await rarExtract(read(path), files)).map(([n, b]) => [n, toArrayBuffer(b)]);
    return { result: entries, transfer: entries.map(([, b]) => b) };
  },
  async toCbz({ data }) {
    const ab = toArrayBuffer(await rarToCbz(data));
    return { result: ab, transfer: [ab] };
  },
};

parentPort.on('message', async ({ id, op, args }) => {
  try {
    const { result, transfer } = await OPS[op](args);
    parentPort.postMessage({ id, result }, transfer || []);
  } catch (e) {
    parentPort.postMessage({ id, error: String(e?.message || e) });
  }
});
