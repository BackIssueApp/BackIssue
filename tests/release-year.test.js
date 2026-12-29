// Telling volumes of the same name apart, reading a year that lost its
// brackets, and giving a download its catalog issue's date (#24, #25, #28).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import config from '../src/config.js';
import { parseReleaseName, scoreRelease, autoTarget, autoQueries } from '../src/sources/usenet.js';
import { scoreCandidate } from '../src/sourcekit/define.js';
import { buildCbz, buildIssueContext, finishImport } from '../src/downloader.js';
import { initRssTables, buildWantedIndex, matchFeedItems } from '../src/rsswatch.js';
import {
  openDb, upsertSeries, setSeriesCv, setFollowed, upsertCvSeries, upsertCvIssue, ensureCvIssueRow, getIssueById, withIssueDates,
} from '../src/db.js';

const pick = ({ series, number, year }) => ({ series, number, year });

test('a bare year right after the number is the year, not the number', () => {
  const want = { series: 'Batman and Robin', number: '21', year: '2025' };
  assert.deepEqual(pick(parseReleaseName('Batman.and.Robin.021.2025.digital.Son.of.Ultron-Empire')), want);
  assert.deepEqual(pick(parseReleaseName('Batman_and_Robin_021__2025___digital___Son_of_Ultron-Empire_')), want);
  assert.deepEqual(pick(parseReleaseName('Amazing.Spider-Man.001.1.2014.digital')), { series: 'Amazing Spider-Man', number: '1.1', year: '2014' });
  assert.deepEqual(pick(parseReleaseName('X-Men -1 1997')), { series: 'X-Men', number: '-1', year: '1997' });
  // Unchanged: a decimal number, a year-like word in the name, an issue numbered like a year.
  assert.deepEqual(pick(parseReleaseName('Spider-Man 000.5')), { series: 'Spider-Man', number: '0.5', year: null });
  assert.deepEqual(pick(parseReleaseName('Spider-Man 2099 001')), { series: 'Spider-Man 2099', number: '1', year: null });
  assert.deepEqual(pick(parseReleaseName('2000AD 2025')), { series: '2000AD', number: '2025', year: null });
});

test('only the start year known: an earlier volume is refused, a later year ranks lower', () => {
  const t = { series: 'Batman and Robin', number: '13', year: '2023' };
  assert.equal(scoreRelease('Batman and Robin 013 (2012) (Digital) (Zone-Empire)', t), null);
  assert.equal(scoreRelease('Batman and Robin 013 (2024) (Digital)', t), 90);
  assert.equal(scoreRelease('Batman and Robin 013 (2022)', t), 90, 'one year early is a dating difference');
  assert.equal(scoreRelease('Batman and Robin 013', t), 100, 'no year says nothing');
});

test("the issue's own date known: other volumes are refused either side", () => {
  const ctx = { seriesTitle: 'Wolverine', seriesYear: '2003', issue: { issue_number: '20', cover_date: '2004-12-01' } };
  const t = autoTarget(ctx, ['Wolverine']);
  assert.equal(scoreRelease('Wolverine 020 (2004)', t), 120);
  assert.equal(scoreRelease('Wolverine 020 (2003)', t), 120, 'tagged with the volume year');
  assert.equal(scoreRelease('Wolverine 020 (2005)', t), 110);
  assert.equal(scoreRelease('Wolverine 020', t), 100);
  for (const y of [1990, 2012, 2021]) assert.equal(scoreRelease(`Wolverine 020 (${y})`, t), null, `${y} is another volume`);
  // A site with structured fields follows the same rule.
  assert.equal(scoreCandidate({ series: 'Wolverine', number: '20', year: 2021 }, t), null);
  assert.equal(scoreCandidate({ series: 'Wolverine', number: '20', year: 2004 }, t), 120);
  // A long run's late issue is no longer marked down for its year.
  const late = autoTarget({ seriesTitle: 'Batman', seriesYear: '1940', issue: { issue_number: '700', cover_date: '2010-08-01' } }, ['Batman']);
  assert.equal(scoreRelease('Batman 700 (2010)', late), 120);
  // Manga and trades are translated and reprinted later than the catalog's date.
  assert.equal(autoTarget({ ...ctx, series: { type: 'manga' } }, ['Wolverine']).issueYear, null);
  assert.equal(autoTarget({ ...ctx, cv: { metron_series_type: 'Trade Paperback' } }, ['Wolverine']).issueYear, null);
});

test('a name with "/" or ":" is also searched without them', () => {
  const ctx = { seriesTitle: 'x', issue: { issue_number: '1' } };
  assert.deepEqual(autoQueries("Batman/Superman: World's Finest", ctx),
    ["Batman/Superman: World's Finest 001", "Batman Superman World's Finest 001"]);
  assert.deepEqual(autoQueries('Saga', ctx), ['Saga 001'], 'nothing extra for a plain name');
});

function wolverine() {
  const db = openDb(':memory:');
  const sid = upsertSeries(db, { title: 'Wolverine (2003)', url: 'cv:77' });
  setSeriesCv(db, sid, 77, { locked: 0 }); setFollowed(db, sid, 1);
  upsertCvSeries(db, { id: 77, name: 'Wolverine', publisher: 'Marvel', start_year: '2003', count_of_issues: 1 });
  upsertCvIssue(db, { id: 7720, cv_series_id: 77, number: '20', name: 'Enemy of the State', cover_date: '2004-12-01' });
  return { db, sid };
}

test('the feed watch skips another volume of the same name', () => {
  const { db } = wolverine();
  initRssTables(db);
  const index = buildWantedIndex(db);
  const item = (title) => ({ guid: title, title, size: 40e6, source: 'usenet', nzbUrl: 'http://n' });
  assert.equal(matchFeedItems([item('Wolverine 020 (2021) (Digital)')], index).length, 0);
  assert.equal(matchFeedItems([item('Wolverine 020 (2021) (Digital)'), item('Wolverine 020 (2004) (Digital)')], index)[0].item.title, 'Wolverine 020 (2004) (Digital)');
});

test("a download is named with its catalog issue's date", async () => {
  const { db, sid } = wolverine();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dated-'));
  const was = config.filePattern;
  try {
    config.filePattern = '{series} {issue} ({date:y})';
    const issue = getIssueById(db, ensureCvIssueRow(db, { seriesId: sid, cvIssueId: 7720 }));
    assert.equal(issue.cover_date, undefined, 'the queue row itself holds no date');
    const ic = { ...await buildIssueContext(db, issue, () => null), seriesPath: dir, comicInfoXml: null };
    const buffer = await buildCbz([{ name: '1.jpg', buffer: Buffer.from('X') }]);
    await finishImport(db, { issue, ic, fetched: { buffer, format: 'cbz' }, source: 'test' });
    assert.deepEqual(fs.readdirSync(dir), ['Wolverine 020 (2004).cbz']);
    // A row that is not tied to a catalog issue is found by its number.
    assert.equal(withIssueDates(db, { issue_number: '20', url: 'https://example.invalid/20' }, 77).cover_date, '2004-12-01');
  } finally { config.filePattern = was; fs.rmSync(dir, { recursive: true, force: true }); }
});
