// The library list: pages, the end of the list, failures and letter jumps.
import '../src/lib/i18n.svelte.js';
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { rail, loadCollection, loadMoreCollection, loadUpTo, fillGap } from '../src/lib/store.svelte.js';

const reply = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });
let size, fail, asked;
beforeEach(async () => {
  size = 5000; fail = false; asked = [];
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const u = new URL(String(url), 'http://x');
    if (u.pathname.endsWith('/counts')) return reply({ all: 5000, missing: 5000 });
    if (u.pathname.endsWith('/jump')) return reply({});
    const offset = Number(u.searchParams.get('offset')), limit = Number(u.searchParams.get('limit'));
    asked.push(offset);
    if (fail) return reply({ error: 'x' }, false);
    return reply({ rows: Array.from({ length: Math.max(0, Math.min(limit, size - offset)) }, (_, i) => ({ id: offset + i + 1, title: `t${offset + i}` })) });
  }));
  await loadCollection();
  asked = [];
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('library list', () => {
  test('an empty page ends the list, whatever the count said', async () => {
    size = 200;
    await loadMoreCollection();
    expect(rail.total).toBe(200);
    await loadMoreCollection();
    expect(asked).toEqual([200]);
  });

  test('a failed page is not asked for again at once', async () => {
    vi.useFakeTimers();
    fail = true;
    await loadMoreCollection(); await loadMoreCollection();
    expect(asked).toEqual([200]);
    await vi.advanceTimersByTimeAsync(60_000);
    fail = false;
    await loadMoreCollection();
    expect(rail.rows.length).toBe(400);
  });

  test('a jump fetches the page it lands on, and the gap fills in place', async () => {
    await loadUpTo(3010);
    expect(asked).toEqual([3000]);
    expect(rail.rows[3010].id).toBe(3011);
    expect(rail.rows[1000].gap).toBe(true);
    fillGap(990, 1010);
    await vi.waitFor(() => expect(rail.loadingMore).toBe(false));
    expect(rail.rows[900].id).toBe(901);
    expect(rail.rows[850].id).toBe(851);
    expect(rail.rows.length).toBe(3200);
    expect(rail.rows.every((r, i) => r.gap || r.id === i + 1)).toBe(true);
  });

  test('a letter after the last title goes to the end of the list', async () => {
    await loadUpTo(5000);
    expect(asked).toEqual([4800]);
    expect(rail.rows[4999].id).toBe(5000);
  });

  test('a jump by an old count leaves no empty places behind', async () => {
    size = 500;
    await loadUpTo(4810);
    expect(rail.rows.length).toBe(200);
    await loadMoreCollection(); await loadMoreCollection(); await loadMoreCollection();
    expect([rail.rows.length, rail.total, rail.rows.some((r) => r.gap)]).toEqual([500, 500, false]);
  });

  test('a refresh of the same list while a gap is filled keeps the order', async () => {
    await loadUpTo(3010);
    const load = loadCollection();
    fillGap(990, 1010);
    await load;
    await new Promise((r) => setTimeout(r, 20));
    expect(rail.rows.map((r) => r.id)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    await loadMoreCollection();
    expect(rail.rows.length).toBe(400);
  });

  test('a jump does not stop a new filter from loading, nor mix the two lists', async () => {
    rail.filter = 'missing';
    const load = loadCollection();
    await loadUpTo(3010); await loadMoreCollection();
    expect(asked).toEqual([0]);
    await load;
    expect(rail.rows.length).toBe(200);
    await loadMoreCollection();
    expect(rail.rows.length).toBe(400);
    rail.filter = 'all';
  });
});
