// "65.DEATHS", "16.HU", "27AU": the letters are part of the issue number, but
// only when the series has such an issue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/db.js';
import { linkFilesToCv, fileIssueKeys, seriesNaming } from '../src/cvmatch.js';

const NUMBERS = ['1', '1A', '5', '5A', '12', '44', '44P', '16', '16.HU', '27', '27AU', '65', '65.DEATHS', '68.DEATHS', '70'];
function link(name, tag = null, numbers = NUMBERS, title = 'The Amazing Spider-Man') {
  const db = D.openDb(':memory:');
  const sid = D.upsertSeries(db, { title, url: 'cv:1' });
  D.upsertCvSeries(db, { id: 1, name: title, start_year: '2022', count_of_issues: numbers.length });
  D.setSeriesCv(db, sid, 1, { locked: 0 });
  numbers.forEach((number, i) => D.upsertCvIssue(db, { id: 100 + i, cv_series_id: 1, number }));
  D.upsertLibraryFile(db, { path: '/c/' + name, dir: '/c', name, size: 1, mtime: 1, valid: 1, ci_number: tag });
  D.linkLibraryFile(db, '/c/' + name, sid, null);
  linkFilesToCv(db, sid, 1);
  const id = db.prepare('SELECT cv_issue_id FROM library_files').pluck().get();
  const key = fileIssueKeys({ name, ci_number: tag }, seriesNaming(db, sid))[0];
  db.close();
  return { number: id == null ? null : numbers[id - 100], key };
}

for (const [name, tag, want] of [
  ['The Amazing Spider-Man 2022 #65.Deaths The 8 Deaths of Spider-Man- Death and the Spider.cbz', null, '65.DEATHS'],
  ['The Amazing Spider-Man 2022 #68.Deaths The 8 Deaths of Spider-Man- Cain is Able.cbz', null, '68.DEATHS'],
  ['The Amazing Spider-Man 065.DEATHS (2024) (Digital).cbz', null, '65.DEATHS'],
  ['The.Amazing.Spider-Man.065.DEATHS.2024.cbz', null, '65.DEATHS'],
  ['The Amazing Spider-Man #16.HU.cbr', null, '16.HU'],
  ['The Amazing Spider-Man 027AU (2013).cbz', null, '27AU'],
  ['The Amazing Spider-Man #65.Deaths.cbz', '65.DEATHS', '65.DEATHS'],
  ['The Amazing Spider-Man #65.Deaths.cbz', '65', '65.DEATHS'], // a tag that only kept the digits
  ['The Amazing Spider-Man #65.Deaths.cbz', '70', '70'], // the tag says another issue
  ['The Amazing Spider-Man #65.cbz', null, '65'],
  ['The Amazing Spider-Man #5.Some Title.cbz', null, '5'], // no issue "5.some"
  ['The Amazing Spider-Man 005 (44p).cbz', null, '5'],
  // Letters elsewhere in the name, though the series has those issues too.
  ['The Amazing Spider-Man #005 - Part 1A.cbz', null, '5'],
  ['The Amazing Spider-Man #005 - Apartment No. 1A.cbz', null, '5'],
  ['The Amazing Spider-Man #005 - Apartment No. 5A.cbz', null, '5'],
  ['001 - The Amazing Spider-Man #1A.cbz', null, '1A'], // a reading order in front
  ['The Amazing Spider-Man #005 - Part 5A.cbz', null, '5'],
  ['The Amazing Spider-Man (2016) 44p c2c 012 (Digital).cbz', null, '12'],
  ['The Amazing Spider-Man (2016) 44p c2c 044.cbz', null, '44'],
  ['The Amazing Spider-Man Issue005 - Part 5A.cbz', null, '5'],
  ['The Amazing Spider-Man Issue027AU.cbz', null, '27AU'],
  ['The Amazing Spider-Man #98765 - Part 1A.cbz', null, null],
  ['The Amazing Spider-Man Vol. 1 #1A.cbz', null, '1A'],
  ['The Amazing Spider-Man (2016) 027AU.cbz', null, '27AU'],
  ['The Amazing Spider-Man 065.DEATHS.2024.cbz', null, '65.DEATHS'],
  ['The Amazing Spider-Man #-1A.cbz', null, '1'], // a minus is never read as 1A
]) {
  test(`${name}${tag ? ` (tagged ${tag})` : ''} is issue ${want}`, () => {
    const r = link(name, tag);
    assert.equal(r.number, want);
    if (want) assert.equal(r.key, want.toLowerCase());
  });
}

test('letters in the series title are not the issue', () => {
  assert.equal(link('Agent 27AU #005.cbz', null, NUMBERS, 'Agent 27AU').number, '5');
  assert.equal(link('Kaiju.No.8.005A.cbz', null, NUMBERS, 'Kaiju No. 8').number, '5A');
});

test('a manga volume tag still beats a lettered number in a name that is not the series', () => {
  const naming = { titles: ['Foo'], manga: true, lettered: new Set(['5a']) };
  assert.equal(fileIssueKeys({ name: 'Other 005A.cbz', ci_volume: '3' }, naming)[0], '3');
});
