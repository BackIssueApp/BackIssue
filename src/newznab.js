// Multi-indexer Newznab search. Comics coverage varies wildly per indexer, so we
// query several (config: one `name | url | apikey` per line) and merge results.
// Indexer requests are NOT sent through the scraping proxy — indexers authenticate
// by API key and often rate-limit or ban on IP churn.
import { load } from 'cheerio';
import { readCapped } from './readcapped.js';

// An indexer that stops answering must not hold a search (and the queue worker
// waiting on it) for the HTTP stack's 5-minute default.
const INDEXER_TIMEOUT_MS = 30_000;
export const MAX_FEED_BYTES = 32 * 1024 * 1024; // a page of results is well under one

// Parse the settings textarea into indexer descriptors. Blank lines and lines
// starting with # are ignored. Fields are pipe-separated: name | url | apikey.
export function parseIndexers(str) {
  if (!str) return [];
  return String(str)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((line) => {
      const [name, url, apiKey] = line.split('|').map((s) => (s || '').trim());
      return { name: name || url, url: (url || '').replace(/\/+$/, ''), apiKey: apiKey || '' };
    })
    .filter((i) => i.url);
}

// Newznab search endpoint. cat 7030 = Books/Comics on most indexers; pass cat=''
// to search uncategorised. An indexer descriptor may pin its own `cat`, which
// wins over the caller's — indexer providers (e.g. Prowlarr) use this to scope
// general-purpose indexers to comic categories.
// Tolerate a URL saved with a trailing /api (some indexer UIs include it) so we
// don't build /api/api.
const apiRoot = (url) => String(url || '').replace(/\/+$/, '').replace(/\/api$/i, '');

export function buildSearchUrl(indexer, query, { cat = '7030', limit = 50 } = {}) {
  const p = new URLSearchParams({ t: 'search', o: 'json', apikey: indexer.apiKey, limit: String(limit) });
  // A present-but-EMPTY q trips "Missing parameter" on some servers (althub),
  // while omitting it entirely is the standard "latest uploads" (RSS) request.
  if (String(query || '').trim()) p.set('q', query);
  const useCat = indexer.cat !== undefined ? indexer.cat : cat;
  if (useCat) p.set('cat', useCat);
  return `${apiRoot(indexer.url)}/api?${p.toString()}`;
}

// Some servers answer XML even when o=json is requested (notably for
// empty-query "latest uploads" calls). Dispatch on the payload's first char —
// the same tolerance torznab.js has always needed for Prowlarr.
export function parseNewznab(text, indexerName) {
  const t = String(text || '').trimStart();
  if (t.startsWith('{') || t.startsWith('[')) {
    try { return parseNewznabJson(JSON.parse(t), indexerName); } catch { return []; }
  }
  const em = /<error[^>]*\bdescription="([^"]*)"/i.exec(t);
  if (em) throw new Error(`indexer error: ${em[1]}`);
  return parseNewznabXml(t, indexerName);
}

// Newznab's RSS/XML form: NZB url on <link> or the enclosure, size on the
// enclosure length or a newznab:attr.
function parseNewznabXml(xml, indexerName) {
  const $ = load(xml, { xmlMode: true });
  const out = [];
  $('item').each((_, el) => {
    const item = $(el);
    const enc = item.find('enclosure').first();
    const link = (item.find('link').first().text() || '').trim() || null;
    const nzbUrl = enc.attr('url') || link;
    if (!nzbUrl) return;
    let size = Number(enc.attr('length')) || 0;
    if (!size) {
      item.children().each((__, a) => {
        const tag = a.tagName || a.name || '';
        if (/(^|:)attr$/i.test(tag) && ($(a).attr('name') || '').toLowerCase() === 'size') {
          size = Number($(a).attr('value')) || 0;
        }
      });
    }
    out.push({
      title: (item.find('title').first().text() || '(untitled)').trim(),
      guid: (item.find('guid').first().text() || '').trim() || nzbUrl,
      nzbUrl, size, indexer: indexerName,
    });
  });
  return out;
}

// Newznab JSON is inconsistent across servers: `item` may be an object or an
// array; the NZB link lives on `link`, `enclosure.@attributes.url`, or
// `enclosure.url`; size on `size`, the enclosure length, or a newznab attr.
export function parseNewznabJson(json, indexerName) {
  const items = json?.channel?.item ?? json?.item ?? [];
  const list = Array.isArray(items) ? items : [items];
  const out = [];
  for (const it of list) {
    if (!it) continue;
    const enc = it.enclosure || {};
    const encAttr = enc['@attributes'] || enc.attributes || enc;
    const nzbUrl = it.link || encAttr.url || null;
    if (!nzbUrl) continue;
    let size = Number(it.size ?? encAttr.length ?? 0) || 0;
    if (!size && Array.isArray(it.attr)) {
      const s = it.attr.find((a) => (a['@attributes'] || a)?.name === 'size');
      if (s) size = Number((s['@attributes'] || s).value) || 0;
    }
    // guid arrives as a plain string on some indexers and as an object (with the
    // value under #text or text) on others — and some object shapes carry no text
    // at all. Coerce to a string ALWAYS; an object leaking through here ends up
    // bound to SQL later, where better-sqlite3 reads it as a named-parameter bag
    // ("Too few parameter values were provided").
    const rawGuid = it.guid && typeof it.guid === 'object' ? (it.guid['#text'] ?? it.guid.text) : it.guid;
    const guid = (typeof rawGuid === 'string' && rawGuid.trim()) || (typeof rawGuid === 'number' ? String(rawGuid) : '') || nzbUrl;
    out.push({ title: it.title || '(untitled)', guid, nzbUrl, size, indexer: indexerName });
  }
  return out;
}

// Probe an indexer with a small comics search: proves the URL is a Newznab API,
// the API key authenticates, and comics results come back. Returns
// { ok, message, results } — ok:false with a human message on any failure.
export async function testIndexer(indexer, { fetchImpl = fetch } = {}) {
  if (!indexer?.url) return { ok: false, message: 'A URL is required.' };
  const url = buildSearchUrl(indexer, 'batman', { cat: '7030', limit: 1 });
  let res;
  try { res = await fetchImpl(url, { signal: AbortSignal.timeout(INDEXER_TIMEOUT_MS), headers: { 'User-Agent': 'comic-metadata-client/1.0' } }); }
  catch (e) { return { ok: false, message: `Connection failed: ${e.message}` }; }
  if (!res.ok) return { ok: false, message: `HTTP ${res.status} — check the URL.` };
  const text = await readCapped(res, MAX_FEED_BYTES).catch((e) => (e?.code === 'REPLY_TOO_BIG' ? Promise.reject(e) : ''));
  const t = text.trimStart();
  const looksXmlFeed = t.startsWith('<') && /<(\?xml|rss|feed|channel|item|error)\b/i.test(t.slice(0, 400));
  if (!t.startsWith('{') && !t.startsWith('[') && !looksXmlFeed) {
    // An HTML login page also starts with '<' — require actual feed markers.
    return { ok: false, message: 'Response was not a Newznab feed — is this the Newznab API URL?' };
  }
  if (t.startsWith('{') || t.startsWith('[')) {
    // JSON error envelope carries the useful message ("Incorrect user credentials").
    let json = null;
    try { json = JSON.parse(t); } catch { /* fall through to the parser below */ }
    const err = json?.error;
    if (err) {
      const d = err.description || err['@attributes']?.description || err.code || JSON.stringify(err);
      return { ok: false, message: `Indexer error: ${d}` };
    }
  }
  let results;
  try { results = parseNewznab(text, indexer.name || 'test').length; }
  catch (e) { return { ok: false, message: `Indexer error: ${String(e?.message || e).replace(/^indexer error: /, '')}` }; }
  return {
    ok: true,
    results,
    message: results > 0
      ? `Connected — API key valid, comics search returned results.`
      : `Connected — API key valid, but the test search found no comics.`,
  };
}

export async function searchIndexer(indexer, query, { fetchImpl = fetch, cat = '7030', limit = 50 } = {}) {
  const url = buildSearchUrl(indexer, query, { cat, limit });
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(INDEXER_TIMEOUT_MS), headers: { 'User-Agent': 'comic-metadata-client/1.0' } });
  if (!res.ok) throw new Error(`${indexer.name}: HTTP ${res.status}`);
  return parseNewznab(await readCapped(res, MAX_FEED_BYTES, indexer.name), indexer.name);
}

// Search every indexer; failures are logged and skipped so one dead indexer
// doesn't sink the whole search. Returns all results, largest first (a proxy for
// completeness/quality when we can't inspect contents).
export async function searchNewznab(indexers, query, { fetchImpl = fetch, cat = '7030', limit = 50 } = {}) {
  const settled = await Promise.allSettled(indexers.map((ix) => searchIndexer(ix, query, { fetchImpl, cat, limit })));
  const results = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') results.push(...r.value);
    else console.warn(`newznab: ${indexers[i]?.name} search failed —`, r.reason?.message || r.reason);
  });
  return results.sort((a, b) => b.size - a.size);
}
