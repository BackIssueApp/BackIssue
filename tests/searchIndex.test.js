import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDb, collectionSeries, collectionPage, collectionBuckets, upsertSeries, SERIES_TYPES, SELF_DESCRIBED_TYPES } from '../src/db.js';
import { fillSearchIndex, updateSearchIndex, searchIndexPending, indexText } from '../src/searchIndex.js';

function seed(db) {
  for (const t of ['ebook']) { if (!SERIES_TYPES.includes(t)) SERIES_TYPES.push(t); SELF_DESCRIBED_TYPES.add(t); }
  let n = 0;
  const comic = (title, { cvName, publisher } = {}) => {
    const id = upsertSeries(db, { title, url: `x:${++n}` });
    db.prepare('UPDATE series SET followed=1 WHERE id=?').run(id);
    if (cvName) {
      db.prepare('INSERT INTO cv_series (comicvine_id, name, publisher) VALUES (?,?,?)').run(9000 + n, cvName, publisher || null);
      db.prepare('UPDATE series SET cv_id=? WHERE id=?').run(9000 + n, id);
    }
    return id;
  };
  const books = (title, author, titles) => {
    const id = db.prepare("INSERT INTO series (title, url, publisher, type) VALUES (?,?,?,'ebook')").run(title, `ebook:${++n}`, author).lastInsertRowid;
    for (const t of titles) db.prepare('INSERT INTO issues (series_id, title, url) VALUES (?,?,?)').run(id, t, `ebook:i${++n}`);
    return Number(id);
  };
  return { comic, books };
}
const titles = (db, search, opts = {}) => collectionSeries(db, { search, ...opts }).map((r) => r.id);
// Every query path must return the same series.
function check(db, search, want) {
  const sorted = [...want].sort((a, b) => a - b);
  const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);
  assert.deepEqual(ids(collectionSeries(db, { search })), sorted, `list: ${search}`);
  for (const sort of ['title', 'missing', 'added', 'relevance']) {
    const page = collectionPage(db, { search, sort, keys: ['all'], limit: 50 });
    assert.deepEqual(ids(page.rows), sorted, `${sort}: ${search}`);
    assert.equal(page.total, want.length);
  }
  const beforeZ = db.prepare("SELECT COUNT(*) FROM series WHERE title < 'Z' AND id IN (SELECT value FROM json_each(?))").pluck().get(JSON.stringify(want));
  assert.equal(collectionBuckets(db, { search }).Z, beforeZ);
}

test('search: any word order, accents, punctuation, inside words, other scripts', () => {
  const db = openDb(':memory:');
  const { comic, books } = seed(db);
  const earthsea = books('Earthsea', 'Ursula K. Le Guin', ['A Wizard of Earthsea', 'The Tombs of Atuan']);
  const jane = books('Jane Eyre', 'Charlotte Brontë', ['Jane Eyre']);
  const spider = comic('spidey', { cvName: 'The Amazing Spider-Man', publisher: 'Marvel' });
  const batman = comic('Batman & Robin');
  const titan = comic('進撃の巨人');
  const blacksad = comic('Übel Łódź Straße');
  const pct = comic('100% Perfect');
  check(db, 'le guin ursula', [earthsea]);
  check(db, 'tombs atuan', [earthsea]);
  check(db, 'guin wizard', [earthsea]);
  check(db, 'bronte', [jane]);
  check(db, 'BRONTË eyre', [jane]);
  check(db, 'spiderman', [spider]);
  check(db, 'spider-man', [spider]);
  check(db, 'marvel spider man', [spider]);
  check(db, 'batman and robin', [batman]);
  check(db, 'batman & robin', [batman]);
  check(db, 'atma', [batman]);
  check(db, '巨人', [titan]);
  check(db, 'ubel lodz strasse', [blacksad]);
  check(db, '100%', [pct]);
  check(db, '%', [pct]); // punctuation alone: plain text match
  check(db, "o'zzz\" OR *", []);
  check(db, 'wizard batman', []);
  assert.deepEqual(titles(db, 'atuan', { excludeSelfDescribed: true }), []);
  assert.equal(indexText('Spider-Man', 'Spider-Man'), ' spider man spiderman ');
});

test('search: best match first', () => {
  const db = openDb(':memory:');
  const { comic, books } = seed(db);
  const inside = books('Collected', 'Someone', ['Dune']);
  const words = comic('Messiah of the Dune Sea');
  const infix = comic('A Sanddunes Story');
  const starts = comic('Dune Messiah');
  const exact = comic('Dune');
  const want = [exact, starts, words, infix, inside];
  for (const rows of [collectionPage(db, { search: 'dune', sort: 'relevance', limit: 50 }).rows, collectionSeries(db, { search: 'dune', sort: 'relevance' }),
    collectionPage(db, { search: 'dune', sort: 'relevance', filter: 'all', collectionsOnly: false, limit: 50 }).rows]) assert.deepEqual(rows.map((r) => r.id), want);
  assert.deepEqual(collectionSeries(db, { search: 'dune', sort: 'relevance', excludeSelfDescribed: true }).map((r) => r.id), want.slice(0, 4));
  // No search to rank by: title order.
  assert.deepEqual(collectionPage(db, { sort: 'relevance', limit: 50 }).rows.map((r) => r.id), collectionPage(db, { limit: 50 }).rows.map((r) => r.id));
});

test('search: follows every change, also from another connection', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bi-search-')), 'c.db');
  const db = openDb(file);
  const { comic, books } = seed(db);
  const id = comic('Alpha', { cvName: 'Alpha Flight', publisher: 'Marvel' });
  const book = books('Saga', 'Ann Author', ['First']);
  check(db, 'alpha', [id]);
  const other = new Database(file); // a plugin
  const cv = db.prepare('SELECT cv_id FROM series WHERE id=?').get(id).cv_id;
  other.prepare("UPDATE cv_series SET name='Omega Men' WHERE comicvine_id=?").run(cv);
  check(db, 'omega', [id]);
  check(db, 'flight', []);
  other.prepare("INSERT INTO issues (series_id, title, url) VALUES (?, 'Second Helping', 'ebook:z')").run(book);
  check(db, 'helping', [book]);
  other.prepare("UPDATE issues SET title='Third' WHERE url='ebook:z'").run();
  check(db, 'helping', []);
  other.prepare("INSERT OR IGNORE INTO issues (series_id, title, url) VALUES (?, 'Fourth', 'ebook:y')").run(book);
  other.prepare("INSERT OR REPLACE INTO issues (series_id, title, url) VALUES (?, 'Fifth', 'ebook:y')").run(book);
  check(db, 'fifth', [book]);
  other.prepare('UPDATE series SET publisher=? WHERE id=?').run('Bea Writer', book);
  check(db, 'writer bea', [book]);
  // Unrelated writes cost no re-indexing.
  other.prepare("UPDATE issues SET status='done', title=title").run();
  assert.equal(searchIndexPending(db), false);
  // Another writer is busy: the search still answers, from the rows themselves.
  other.prepare("UPDATE series SET title='Zebra' WHERE id=?").run(book);
  other.exec('BEGIN IMMEDIATE');
  const t = Date.now();
  check(db, 'zebra', [book]);
  assert.ok(Date.now() - t < 1000, 'did not wait for the lock');
  other.exec('COMMIT');
  assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
  other.prepare('DELETE FROM issues WHERE series_id=?').run(book);
  other.prepare('DELETE FROM series WHERE id=?').run(book);
  check(db, 'zebra', []);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM series_search').get().n, 1);
  other.close(); db.close();
});

test('search: an existing catalog is indexed in the background and usable meanwhile', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bi-search-')), 'c.db');
  let db = openDb(file);
  const { comic } = seed(db);
  const ids = Array.from({ length: 1200 }, (_, i) => comic(`Series ${i} Nightfall`));
  while (updateSearchIndex(db));
  db.exec('DELETE FROM series_search_meta'); // as before the index existed
  db.close();
  db = openDb(file);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM series_search').get().n, 0);
  assert.equal(collectionPage(db, { search: 'nightfall', keys: ['all'], limit: 5 }).total, ids.length);
  await fillSearchIndex(db);
  assert.equal(searchIndexPending(db), false);
  assert.equal(collectionPage(db, { search: 'nightfall series', keys: ['all'], limit: 5 }).total, ids.length);
  db.close();
  db = openDb(file);
  assert.equal(searchIndexPending(db), false, 'a restart does not index again');
  db.close();
});
