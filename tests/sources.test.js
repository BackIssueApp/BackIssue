import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderedSources, allSources } from '../src/sources/index.js';
import { pluginApi } from '../src/plugins.js';
import { matchesIssue, buildQuery, parseReleaseName, normalizeSeries, scoreRelease, importCompleted, suspiciouslySmall, autoQueries, autoTarget, manualQueries, manualTarget, releaseLink } from '../src/sources/usenet.js';
import { isCollectedSeries, stripEditionSuffix, collectedQueries } from '../src/editions.js';
import { openDb, upsertSeries, ensureCvIssueRow, upsertCvSeries, upsertCvIssue } from '../src/db.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';

// A fake immediate source stands in for an external source plugin (a real
// catalog source lives in its own plugin and is tested there).
const fake = { id: 'fake', label: 'fake', isEnabled: (c) => c?.fakeEnabled !== false, find: async () => null, fetch: async () => ({}) };
pluginApi.registerSource(fake);
const ids = (config) => orderedSources(config).map((s) => s.id);

test('ensureCvIssueRow: creates a synthetic queue row, idempotent by cv issue id', () => {
  const db = openDb(':memory:');
  const sid = upsertSeries(db, { title: 'X', url: 'cv:1' });
  const a = ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 555, number: '1', title: 'X #1' });
  const b = ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 555, number: '1', title: 'X #1' });
  assert.equal(a, b); // same row reused
  const row = db.prepare('SELECT * FROM issues WHERE id=?').get(a);
  assert.equal(row.url, 'cvissue:555');
  assert.equal(row.issue_number, '1');
});

test('orderedSources: only enabled sources appear', () => {
  assert.ok(ids({}).includes('fake'));    // enabled by default
  assert.ok(!ids({}).includes('usenet')); // usenet needs config
});

test('orderedSources: a source can be disabled', () => {
  assert.ok(!ids({ fakeEnabled: false }).includes('fake'));
});

test('orderedSources: usenet enabled requires indexers + client url', () => {
  assert.ok(!ids({ usenetEnabled: true }).includes('usenet')); // no indexers
  const full = { usenetEnabled: true, newznabIndexers: 'nz | https://nz/ | key', nzbClientUrl: 'http://sab:8080' };
  assert.ok(ids(full).includes('usenet'));
});

test('orderedSources: priority setting reorders enabled sources', () => {
  const full = { usenetEnabled: true, newznabIndexers: 'nz | https://nz/ | key', nzbClientUrl: 'http://sab:8080', fakeEnabled: true, sourcePriority: 'usenet,fake' };
  const ranked = ids(full).filter((id) => id === 'usenet' || id === 'fake');
  assert.deepEqual(ranked, ['usenet', 'fake']);
});

test('all sources implement the interface', () => {
  for (const s of allSources) {
    assert.equal(typeof s.id, 'string');
    assert.equal(typeof s.isEnabled, 'function');
    assert.equal(typeof s.find, 'function');
    // Immediate sources fetch a file; deferred sources grab and hand off.
    if (s.kind === 'deferred') assert.equal(typeof s.grab, 'function');
    else assert.equal(typeof s.fetch, 'function');
  }
});

test('usenet matchesIssue: exact series + issue number', () => {
  assert.equal(matchesIssue('Invincible 001 (2003) (digital)', 'Invincible', '1'), true);
  assert.equal(matchesIssue('Invincible 012 (2004)', 'Invincible', '12'), true);
  assert.equal(matchesIssue('Invincible 012 (2004)', 'Invincible', '1'), false); // 12 != 1
  assert.equal(matchesIssue('Saga 001', 'Invincible', '1'), false);              // wrong series
  assert.equal(matchesIssue('Invincible 001 (2003)', 'Invincible', ''), true);   // no number wanted → series match
  // The reported bug: a different Spider-Man volume must NOT match "Spider-Man".
  assert.equal(matchesIssue('Amazing Spider-Man - Peter Parker The One And Only 001 (2014) (digital) (Marika-Empire)', 'Spider-Man', '1'), false);
  assert.equal(matchesIssue('Spider-Man 001 (1990) (digital)', 'Spider-Man', '1'), true);
});

test('importCompleted: packs a loose-images release into an ordered CBZ', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usimport-'));
  const sub = path.join(dir, '2000AD 1127'); fs.mkdirSync(sub);
  // Out-of-lexical-order names to prove natural sort (page 2 before page 10).
  for (const n of ['page10.jpg', 'page2.jpg', 'page1.jpg']) fs.writeFileSync(path.join(sub, n), Buffer.from('img-' + n));
  fs.writeFileSync(path.join(sub, 'info.nfo'), 'ignore me'); // non-image is skipped
  const r = await importCompleted(dir, '2000AD 1127');
  assert.equal(r.format, 'cbz');
  const zip = await JSZip.loadAsync(r.buffer);
  const names = Object.keys(zip.files).sort();
  assert.deepEqual(names, ['001.jpg', '002.jpg', '003.jpg']); // renamed, padded, ordered
  assert.equal(await zip.file('001.jpg').async('string'), 'img-page1.jpg'); // page1 → 001 (natural order)
  fs.rmSync(dir, { recursive: true, force: true });
});

test('importCompleted: a single-file path (single-file torrent) imports that file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usimport-'));
  const cbz = path.join(dir, '2000AD 1234.cbz');
  const zip = new JSZip(); zip.file('001.jpg', Buffer.from([0xff, 0xd8, 0xff, 1]));
  fs.writeFileSync(cbz, await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }));
  const r = await importCompleted(cbz, '2000AD 1234'); // path is the file itself, not a dir
  assert.equal(r.format, 'cbz');
  assert.equal(r.srcPath, cbz);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('importCompleted: no archive and no images → clear error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usimport-'));
  fs.writeFileSync(path.join(dir, 'readme.txt'), 'x');
  await assert.rejects(() => importCompleted(dir, 'X'), /no comic archive or page images/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('importCompleted: a damaged extra archive next to the real comic is skipped', async () => {
  // The reported failure: two files in the finished folder; the walk happened to
  // hit the broken one first and the whole import failed. Candidates are now
  // ranked (comic extensions before generic .rar leftovers) and tried in order.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usimport-'));
  fs.writeFileSync(path.join(dir, 'aaa-leftover.rar'), Buffer.from('Rar!\x1a\x07\x00garbage-not-a-real-archive'));
  const zip = new JSZip(); zip.file('001.jpg', Buffer.from([0xff, 0xd8, 0xff, 1]));
  const cbz = path.join(dir, 'zzz-comic.cbz');
  fs.writeFileSync(cbz, await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }));
  const r = await importCompleted(dir, 'X');
  assert.equal(r.format, 'cbz');
  assert.equal(r.srcPath, cbz); // the real comic won despite sorting after the .rar
  fs.rmSync(dir, { recursive: true, force: true });
});

test('importCompleted: a ZIP mislabeled as .cbr is imported by its real format', async () => {
  // Feeding ZIP bytes to the RAR extractor is a guaranteed "damaged archive"
  // error — the format must come from the bytes, not the extension.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usimport-'));
  const zip = new JSZip(); zip.file('001.jpg', Buffer.from([0xff, 0xd8, 0xff, 1]));
  const cbr = path.join(dir, 'comic.cbr');
  fs.writeFileSync(cbr, await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }));
  const r = await importCompleted(dir, 'X');
  assert.equal(r.format, 'cbz');
  assert.equal(r.srcPath, cbr); // returned as-is (ZIP bytes), not run through RAR
  fs.rmSync(dir, { recursive: true, force: true });
});

test('importCompleted: every archive damaged but loose pages present → pages win', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usimport-'));
  fs.writeFileSync(path.join(dir, 'broken.cbr'), Buffer.from('Rar!\x1a\x07\x00garbage'));
  for (let i = 1; i <= 5; i++) fs.writeFileSync(path.join(dir, `page${i}.jpg`), Buffer.from('img'));
  const r = await importCompleted(dir, 'X');
  assert.equal(r.format, 'cbz'); // packed from the loose pages
  fs.rmSync(dir, { recursive: true, force: true });
});

test('usenet scoreRelease: matches an alias (2000AD ↔ 2000 AD), still rejects others', () => {
  const target = { series: '2000 AD', names: ['2000 AD', '2000AD'], number: '1' };
  assert.notEqual(scoreRelease('2000AD 001 (2016)', target), null); // indexer name → matches via alias
  assert.notEqual(scoreRelease('2000 AD 001 (2016)', target), null); // canonical name → still matches
  assert.equal(scoreRelease('2000 AD Sci-Fi Special 001', target), null); // different series → rejected
});

test('usenet normalizeSeries: leading "the" and & handled, distinct names differ', () => {
  assert.equal(normalizeSeries('The Amazing Spider-Man'), normalizeSeries('Amazing Spider-Man'));
  assert.equal(normalizeSeries('Spider-Man') === normalizeSeries('Amazing Spider-Man'), false);
  assert.equal(normalizeSeries('Hawkeye & Mockingbird'), normalizeSeries('Hawkeye and Mockingbird'));
});

test('usenet parseReleaseName: series / number / year', () => {
  assert.deepEqual(parseReleaseName('Spider-Man 001 (1990) (digital) (Group)'), { series: 'Spider-Man', number: '1', year: '1990', marker: null });
  assert.deepEqual(parseReleaseName('Amazing Spider-Man 700 (2013)'), { series: 'Amazing Spider-Man', number: '700', year: '2013', marker: null });
  assert.deepEqual(parseReleaseName('Batman 05 (of 12) (2016)'), { series: 'Batman', number: '5', year: '2016', marker: null });
  assert.deepEqual(parseReleaseName('Spider-Man 2099 001 (1992)'), { series: 'Spider-Man 2099', number: '1', year: '1992', marker: null }); // volume number stays in series
  // decimal issue numbers survive (the ½ promo / point-ones): dot between digits kept
  assert.deepEqual(parseReleaseName('Spider-Man 000.5 (1998) (Marvel-Wizard)'), { series: 'Spider-Man', number: '0.5', year: '1998', marker: null });
  assert.deepEqual(parseReleaseName('Amazing Spider-Man 001.1 (2014)'), { series: 'Amazing Spider-Man', number: '1.1', year: '2014', marker: null });
  // "-1" (Marvel Flashback) issues: the leading minus is the issue number...
  assert.deepEqual(parseReleaseName('X-Men -1 (1997)'), { series: 'X-Men', number: '-1', year: '1997', marker: null });
  // ...but a hyphen inside a series name (X-23) is NOT mistaken for a negative.
  assert.deepEqual(parseReleaseName('X-23 5 (2010)'), { series: 'X-23', number: '5', year: '2010', marker: null });
  // An inline volume marker ("vN", "Vol N") identifies the volume, not the
  // series — strip it so the series matches its catalog name. (This is the
  // Stumptown-#6/#7 bug: the only release was "Stumptown v3 007", and the "v3"
  // left in the series made the strict auto-matcher reject a perfect match.)
  assert.deepEqual(parseReleaseName('Stumptown v3 007 (2015) (Digital-Empire)'), { series: 'Stumptown', number: '7', year: '2015', marker: null });
  assert.deepEqual(parseReleaseName('Batman v2 012 (2013)'), { series: 'Batman', number: '12', year: '2013', marker: null });
  assert.deepEqual(parseReleaseName('Batman Vol 2 012 (2013)'), { series: 'Batman', number: '12', year: '2013', marker: null });
  // The digits are required: a name that merely contains a volume number stays
  // intact ("Spider-Man 2099" above), and a hyphenated name isn't touched.
  assert.deepEqual(parseReleaseName('X-23 v3 001 (2018)'), { series: 'X-23', number: '1', year: '2018', marker: null });
});

test('usenet: an inline volume marker no longer defeats the auto-matcher (Stumptown #7)', () => {
  // The real-world failure: the indexer carried the issue only as
  // "Stumptown v3 007", and auto-search found no match while a manual search
  // (which never applies the strict score filter) surfaced it fine.
  const want = { series: 'Stumptown', names: ['Stumptown'], number: '7', year: 2014 };
  assert.notEqual(scoreRelease('Stumptown v3 007 (2015) (Digital-Empire)', want), null);
  // Still the same issue-number discipline: v3 #6 does not satisfy a want for #7.
  assert.equal(scoreRelease('Stumptown v3 006 (2014)', want), null);
});

test('usenet: "-1" (Flashback) issues are searchable and matched, not confused with #1', () => {
  // the query carries the literal -1, not just the broad series name
  assert.equal(buildQuery({ seriesTitle: 'X-Men', issue: { issue_number: '-1' } }), 'X-Men -1');
  const want = { series: 'X-Men', names: ['X-Men'], number: '-1', year: '1991' };
  assert.notEqual(scoreRelease('X-Men -1 (1997) (Digital)', want), null); // the -1 release matches
  assert.equal(scoreRelease('X-Men 001 (1991)', want), null);             // #1 is not #-1
  // and a want for #1 is NOT satisfied by the -1 release
  assert.equal(scoreRelease('X-Men -1 (1997)', { series: 'X-Men', names: ['X-Men'], number: '1' }), null);
});

test('usenet scoreRelease: fractional issue numbers match (½ / 1/2 / 0.5 / 000.5)', () => {
  const title = 'Spider-Man 000.5 (1998) (Marvel-Wizard) (c2c) (Raven-DCP)';
  for (const number of ['½', '1/2', '0.5', '.5', '000.5']) {
    assert.notEqual(scoreRelease(title, { series: 'Spider-Man', number }), null, `expected ${number} to match 000.5`);
  }
  assert.equal(scoreRelease(title, { series: 'Spider-Man', number: '12' }), null); // not the ½ issue
  assert.equal(scoreRelease(title, { series: 'Spider-Man', number: '5' }), null);  // 000.5 is 0.5, not 5
});

test('usenet scoreRelease: year ranks matches, mismatched series rejected', () => {
  // Same series + number, matching volume year scores higher than a mismatch.
  const want = { series: 'Spider-Man', number: '1', year: '1990' };
  const right = scoreRelease('Spider-Man 001 (1990)', want);
  const wrongYear = scoreRelease('Spider-Man 001 (2016)', want);
  assert.ok(right > wrongYear);          // prefer the 1990 volume
  assert.ok(wrongYear != null);          // but a same-series mismatch is still a candidate
  assert.equal(scoreRelease('Web of Spider-Man 001 (1990)', want), null); // different series → rejected
});

test('usenet buildQuery: series + zero-padded number', () => {
  assert.equal(buildQuery({ seriesTitle: 'Invincible', issue: { issue_number: '5' } }), 'Invincible 005');
  assert.equal(buildQuery({ seriesTitle: 'Saga', issue: { issue_number: '' } }), 'Saga');
});

test('suspiciouslySmall: tiny known sizes rejected, unknown and real sizes pass', () => {
  assert.equal(suspiciouslySmall(5 * 1024), true);       // 5KB fake
  assert.equal(suspiciouslySmall(1024 * 1024 - 1), true);
  assert.equal(suspiciouslySmall(3 * 1024 * 1024), false); // real comic
  assert.equal(suspiciouslySmall(0), false);             // unknown ≠ fake
  assert.equal(suspiciouslySmall(undefined), false);
});

test('release matching understands manga chapter/volume tokens', () => {
  // Attached tokens ("c1044", "v03") and marker words before the number.
  assert.equal(matchesIssue('One Piece c1044 (2022) (digital)', 'One Piece', '1044'), true);
  assert.equal(matchesIssue('Berserk v03 (2004) (Digital) (LuCaZ)', 'Berserk', '3'), true);
  assert.equal(matchesIssue('Naruto Ch.105.5', 'Naruto', '105.5'), true);
  assert.equal(matchesIssue('Vagabond Vol. 37', 'Vagabond', '37'), true);
  assert.equal(matchesIssue('Frieren Beyond Journeys End - Chapter 105', 'Frieren Beyond Journeys End', '105'), true);
  // Comic guards: a V-year marker is not a collectible number, and plain
  // western numbering is unchanged.
  assert.equal(matchesIssue('Saga V (2020)', 'Saga', '5'), false);
  assert.equal(matchesIssue('Invincible 012 (2004)', 'Invincible', '12'), true);
  assert.equal(matchesIssue('Invincible 012 (2004)', 'Invincible', '1'), false);
});

test('collected editions: automatic search drops the issue number and accepts numberless releases', () => {
  // Detected from the metadata service's series type, or from the name.
  assert.equal(isCollectedSeries({ kind: 'Trade Paperback' }), true);
  assert.equal(isCollectedSeries({ kind: 'Single Issue', title: 'Batman' }), false);
  assert.equal(isCollectedSeries({ title: 'Batman Secret Files TPB' }), true);
  assert.equal(isCollectedSeries({ title: 'Saga', names: ['Saga', 'Saga Compendium'] }), true);
  assert.equal(isCollectedSeries({ title: 'Absolute Batman' }), false, 'a series name, not an edition');
  assert.equal(stripEditionSuffix('Batman Secret Files TPB'), 'Batman Secret Files');
  assert.equal(stripEditionSuffix('Saga Compendium'), 'Saga');
  assert.equal(stripEditionSuffix('Batman'), 'Batman');
  // Queries: bare name for #1, plus a v02 form for later volumes.
  assert.deepEqual(collectedQueries('Batman Secret Files TPB', { issue_number: '1' }), ['Batman Secret Files TPB']);
  assert.deepEqual(collectedQueries('Batman Secret Files TPB', { issue_number: '2' }), ['Batman Secret Files TPB', 'Batman Secret Files TPB v02']);
  const tpb = { seriesTitle: 'Batman Secret Files', seriesNames: ['Batman Secret Files'], cv: { metron_series_type: 'Trade Paperback' }, issue: { issue_number: '1' } };
  assert.deepEqual(autoQueries('Batman Secret Files', tpb), ['Batman Secret Files']);
  const single = { seriesTitle: 'Batman', seriesNames: ['Batman'], cv: { metron_series_type: 'Single Issue' }, issue: { issue_number: '1' } };
  assert.deepEqual(autoQueries('Batman', single), ['Batman 001'], 'regular runs are unchanged');
  const manga = { seriesTitle: 'Naruto', seriesNames: ['Naruto'], series: { type: 'manga' }, issue: { issue_number: '7' } };
  assert.deepEqual(autoQueries('Naruto', manga), ['Naruto 007', 'Naruto c007']);
  // Matching: a collection's release may lack the number and carry the edition word.
  const t1 = autoTarget(tpb, ['Batman Secret Files']);
  assert.equal(t1.collected, true);
  assert.notEqual(scoreRelease('Batman Secret Files TPB (2024) (Digital) (Zone-Empire)', t1), null, 'numberless = volume 1');
  assert.notEqual(scoreRelease('Batman Secret Files (2024) (Digital)', t1), null);
  assert.equal(scoreRelease('Batman Secret Files TPB 001 (2024)', t1) != null, true, 'a numbered post still matches');
  const t2 = autoTarget({ ...tpb, issue: { issue_number: '2' } }, ['Batman Secret Files']);
  assert.equal(scoreRelease('Batman Secret Files TPB (2024)', t2), null, 'a numberless post is not volume 2');
  assert.notEqual(scoreRelease('Batman Secret Files TPB v02 (2025)', t2), null);
  assert.notEqual(scoreRelease('Batman Secret Files Vol 2 (2025)', t2), null);
  // Regular runs keep the strict rule: no number, no match.
  const ts = autoTarget(single, ['Batman']);
  assert.equal(ts.collected, false);
  assert.equal(scoreRelease('Batman (2016) (Digital)', ts), null);
  assert.equal(scoreRelease('Batman TPB (2016)', ts), null, 'a trade is not issue #1 of the run');
});

test('manual search and the AirDC++-style sources share the collected-edition rules', () => {
  const tpb = { seriesTitle: 'Batman Secret Files', seriesNames: ['Batman Secret Files'], cv: { metron_series_type: 'Trade Paperback' }, issue: { issue_number: '1' }, seriesYear: '2024' };
  assert.deepEqual(manualQueries(tpb), ['Batman Secret Files'], 'no "001" for a trade');
  assert.deepEqual(manualQueries({ ...tpb, issue: { issue_number: '2' } }), ['Batman Secret Files', 'Batman Secret Files v02']);
  assert.deepEqual(manualQueries({ ...tpb, query: ' my own words ' }), ['my own words'], 'free text wins');
  const t = manualTarget(tpb);
  assert.equal(t.collected, true);
  assert.notEqual(scoreRelease('Batman Secret Files TPB (2024) (Digital).cbz', t), null, 'a numberless file is volume 1');
  const single = { seriesTitle: 'Batman', seriesNames: ['Batman', 'Batman (2016)'], cv: { metron_series_type: 'Single Issue' }, issue: { issue_number: '7' } };
  assert.deepEqual(manualQueries(single), ['Batman 007', 'Batman (2016) 007'], 'runs unchanged');
  assert.equal(manualTarget(single).collected, false);
});

test('a source is only asked for library types it actually serves', async () => {
  const { sourceservesType, sourcesForType } = await import('../src/sources/index.js');
  const comics = { id: 'comicsite', types: ['comic'] };
  const manga = { id: 'mangasite', types: ['manga'] };
  const anything = { id: 'indexer' }; // declares nothing: an indexer carries everything

  assert.equal(sourceservesType(comics, 'comic'), true);
  assert.equal(sourceservesType(comics, 'manga'), false, 'a comics site is not searched for manga');
  assert.equal(sourceservesType(manga, 'comic'), false);
  assert.equal(sourceservesType(comics, 'audiobook'), false, 'nor for a type no comic site carries');
  assert.equal(sourceservesType(anything, 'manga'), true, 'an undeclared source still serves everything');
  assert.equal(sourceservesType(comics, null), true, 'an unknown type is never filtered out');

  pluginApi.registerSource({ ...comics, isEnabled: () => true, find: async () => null, fetch: async () => ({}) });
  pluginApi.registerSource({ ...manga, isEnabled: () => true, find: async () => null, fetch: async () => ({}) });
  const ids = (type) => sourcesForType({ fakeEnabled: false }, type).map((s) => s.id);
  assert.ok(ids('comic').includes('comicsite') && !ids('comic').includes('mangasite'));
  assert.ok(ids('manga').includes('mangasite') && !ids('manga').includes('comicsite'));
});

test('a collected edition never satisfies a request for a single issue', async () => {
  const { collectedRelease } = await import('../src/editions.js');
  // The wanted thing is issue 12 of an ordinary run.
  const target = { series: 'Saga', names: ['Saga'], number: '12', year: '2012' };

  // A trade names its VOLUME 12 the way an issue names its number, so before
  // this guard it scored exactly like the issue and could win on ordering.
  assert.equal(scoreRelease('Saga Vol. 12 (TPB) (2025)', target), null);
  assert.equal(scoreRelease('Saga Volume 12 Hardcover (2025)', target), null);
  assert.equal(scoreRelease('Saga 12 (Omnibus) (2025)', target), null);

  // The issue itself is untouched, in either naming style.
  assert.equal(scoreRelease('Saga #12 (2013)', target), 90);
  assert.equal(scoreRelease('Saga 012 (2013)', target), 90);
  assert.equal(scoreRelease('Saga 012 (2012)', target), 120, 'a matching year still scores highest');

  // A bare volume word is ambiguous — a relaunch reads the same — so it is
  // deliberately NOT treated as a collection; rejecting it would lose issues.
  assert.equal(scoreRelease('Saga Vol. 12 (2013)', target), 90);
});

test('a collected run still matches its own releases, including its edition word', () => {
  // The wanted thing IS a collection: "volume 2" is what to look for.
  const target = { series: 'Saga Deluxe Edition', names: ['Saga Deluxe Edition'], number: '2', year: '2016', collected: true };
  assert.ok(scoreRelease('Saga Deluxe Edition v02 (2016)', target) != null);
  assert.ok(scoreRelease('Saga Deluxe Edition 02 (2016)', target) != null);

  // And a series whose OWN name carries the word keeps matching releases that
  // repeat it, even when the request is for a numbered entry in that run.
  const named = { series: 'Batman Secret Files Omnibus', names: ['Batman Secret Files Omnibus'], number: '3', year: '2020' };
  assert.ok(scoreRelease('Batman Secret Files Omnibus 003 (2020)', named) != null,
    'the edition word is part of the name, not an announcement');
});

test('collectedRelease is about the release, judged against the series names', async () => {
  const { collectedRelease } = await import('../src/editions.js');
  assert.equal(collectedRelease('Saga Vol. 12 (TPB) (2025)', ['Saga']), true);
  assert.equal(collectedRelease('Saga #12 (2013)', ['Saga']), false);
  assert.equal(collectedRelease('Saga Vol. 12 (2013)', ['Saga']), false, 'a bare volume word is not enough');
  assert.equal(collectedRelease('Batman Omnibus 003', ['Batman Omnibus']), false, 'explained by the series name');
  assert.equal(collectedRelease('Batman Omnibus 003', ['Batman']), true, 'not explained by the series name');
});

// API callers drive /api/search/grab with less than the web UI sends (#20).
test('releaseLink: a result is grabbed by whichever link field it carries, and a missing one is a clear error', () => {
  assert.equal(releaseLink({ downloadUrl: 'http://t/1.torrent' }), 'http://t/1.torrent');
  assert.equal(releaseLink({ nzbUrl: 'http://n/1.nzb' }), 'http://n/1.nzb');
  assert.equal(releaseLink({ link: 'http://i/x' }), 'http://i/x');
  assert.throws(() => releaseLink({ title: 'no link' }), /no download link/);
});

test('ensureCvIssueRow: a grab that names only the catalog issue takes its number from the cache', () => {
  const db = openDb(':memory:');
  const sid = upsertSeries(db, { title: '[Oshi No Ko]', url: 'cv:147500' });
  upsertCvSeries(db, { id: 147500, name: '[Oshi No Ko]', count_of_issues: 13 });
  upsertCvIssue(db, { id: 1001, cv_series_id: 147500, number: '4', name: 'Volume 4' });
  const id = ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 1001 });
  const row = db.prepare('SELECT title, issue_number FROM issues WHERE id=?').get(id);
  assert.equal(row.issue_number, '4', 'the number the file name and tagger need');
  assert.equal(row.title, '#4');
  // Unknown to the cache: the old placeholder, not a crash.
  const unknown = ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 4242 });
  assert.equal(db.prepare('SELECT issue_number FROM issues WHERE id=?').get(unknown).issue_number, null);
});

// A manga chapter pack must not file chapter N as volume N (#17): the parser
// says which notation the number came with.
test('parseReleaseName: marker tells a chapter number from a volume number', () => {
  assert.equal(parseReleaseName('【OSHI NO KO】 c001 - MOTHER AND CHILD (2022) (Digital) (Antrill)').marker, 'chapter');
  assert.equal(parseReleaseName('Oshi no Ko ch. 12 (2022)').marker, 'chapter');
  assert.equal(parseReleaseName('Frieren - Chapter 5 (2021)').marker, 'chapter');
  assert.equal(parseReleaseName('Oshi no Ko v01 (2023) (Digital)').marker, 'volume');
  assert.equal(parseReleaseName('Berserk Vol. 3 (2004)').marker, 'volume');
  assert.equal(parseReleaseName('Saga 002 (2012)').marker, null, 'a bare number says nothing');
  assert.equal(parseReleaseName('Stumptown v3 005 (2015)').marker, null, 'an inline volume marker is the volume, the number is the issue');
});
