/** The text of a fetch() response, refusing one larger than `max` bytes: the
 *  far side decides how much it sends, and it is all held in memory. */
export async function readCapped(res, max, what = 'the reply') {
  return (await bytesCapped(res, max, what)).toString('utf8');
}
export async function bytesCapped(res, max, what = 'the reply') {
  const tooBig = () => Object.assign(new Error(`more data than allowed (${Math.round(max / 1048576)} MB) from ${what}`), { code: 'REPLY_TOO_BIG' });
  const claimed = Number(res.headers?.get?.('content-length')) || 0;
  if (claimed > max) { res.body?.cancel?.().catch(() => {}); throw tooBig(); }
  if (!res.body?.getReader) { // a stand-in without a stream
    const b = res.arrayBuffer ? Buffer.from(await res.arrayBuffer()) : Buffer.from(await res.text());
    if (b.length > max) throw tooBig();
    return b;
  }
  const chunks = []; let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    if ((size += value.byteLength) > max) { reader.cancel().catch(() => {}); throw tooBig(); }
    chunks.push(value);
  }
}
