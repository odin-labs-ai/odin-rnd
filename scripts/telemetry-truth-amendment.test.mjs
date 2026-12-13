// EXP 015 amendment 01 (2026-12-13): the results are withheld. The amendment is pinned, the frozen pre-registration is
// untouched, nothing measured is committed or stated, and the pages that listed EXP 015 as "no result yet" say instead
// that its results are withheld.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { experiment, renderEvidence, renderProviderBrief, siteReader, withheldBy } from './lab-pages.mjs';
import { amendmentsBeside, renderRecordPage } from './site-records.mjs';
import { BROKER_PATTERNS } from './provider-terms.mjs';

const dir = 'experiments/telemetry-truth';
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const pinned = file => readFileSync(file, 'utf8').trim().split(/\s+/)[0];
const amendment = JSON.parse(readFileSync(`${dir}/amendment-01/amendment.json`, 'utf8'));
const prereg = JSON.parse(readFileSync(`${dir}/preregistration.json`, 'utf8'));

/** Every string anywhere in a JSON value. */
const strings = (node, out = []) => {
  if (typeof node === 'string') out.push(node);
  else if (Array.isArray(node)) node.forEach(n => strings(n, out));
  else if (node && typeof node === 'object') Object.values(node).forEach(n => strings(n, out));
  return out;
};

test('EXP 015 amendment 01 is pinned, copied to the site byte for byte, and leaves the frozen record unchanged', () => {
  assert.equal(pinned(`${dir}/amendment-01/amendment.sha256`), sha(`${dir}/amendment-01/amendment.json`));
  assert.equal(sha('site/data/telemetry-truth/amendment-01.json'), sha(`${dir}/amendment-01/amendment.json`));
  assert.equal(amendment.amends.preregistration, `${dir}/preregistration.json`);
  assert.equal(amendment.amends.preregistrationSha256, sha(`${dir}/preregistration.json`));
  assert.equal(amendment.amends.preregistrationSha256, pinned(`${dir}/preregistration.sha256`));
  assert.equal(prereg.analysis.sha256, sha(prereg.analysis.script), 'the frozen analysis is unchanged');
  assert.equal(amendment.experiment, prereg.experiment.id);
  assert.equal(amendment.results, 'withheld');
  assert.equal(amendment.date, '2026-12-13');
});

test('nothing measured in the window is committed or stated, and no broker is named', () => {
  for (const where of [dir, 'site/data/telemetry-truth']) {
    for (const name of readdirSync(where)) assert.ok(!/^(results|fleet)\.json$|^capture$|^runs/.test(name), `${where}/${name} would publish a result`);
  }
  assert.equal(existsSync(`${dir}/capture`), false);
  // Strip what is not a measurement (dates, experiment ids, file names, hashes, the word sha256); no digit may remain.
  for (const text of strings(amendment)) {
    const rest = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '').replace(/\bEXP \d{3}\b/g, '').replace(/\bamendment-\d{2}\b/g, '').replace(/\b[0-9a-f]{40,64}\b/g, '').replace(/\bsha256\b/g, '');
    if (text === amendment.amendment) continue;
    assert.doesNotMatch(rest, /\d/, `a number in: ${text}`);
    for (const [broker, pattern] of Object.entries(BROKER_PATTERNS)) assert.doesNotMatch(text, pattern, `names ${broker}: ${text}`);
  }
});

test('the withholding amendment is found by number, needs a date, and cannot sit beside published results', () => {
  const files = { 'data/x/amendment-01.json': { title: 'a' }, 'data/x/amendment-02.json': { results: 'withheld', date: '2026-12-13' } };
  assert.deepEqual(withheldBy(path => files[path], 'x'), { file: 'amendment-02.json', date: '2026-12-13' });
  assert.equal(withheldBy(path => ({ 'data/x/amendment-02.json': files['data/x/amendment-02.json'] })[path], 'x'), null, 'numbering stops at the first gap');
  assert.throws(() => withheldBy(path => ({ 'data/x/amendment-01.json': { results: 'withheld' } })[path], 'x'), /has no date/);
  const record = { experiment: { id: 'EXP 999', title: 'Q?' } };
  const read = path => ({ 'data/x/preregistration.json': record, 'data/x/results.json': { n: 1 }, ...files })[path];
  read.quoteProblem = () => null;
  assert.throws(() => experiment(read, 'x'), /withholds the results, but data\/x\/results\.json is published/);
});

test('the evidence page and the provider brief say EXP 015 is withheld, not that its result is still to come', () => {
  const read = siteReader();
  const e = experiment(read, 'telemetry-truth');
  assert.deepEqual(e.withheld, { file: 'amendment-01.json', date: '2026-12-13' });
  for (const html of [renderEvidence(siteReader()), renderProviderBrief(siteReader())]) {
    const item = html.split('<li>').find(li => li.includes('data/telemetry-truth/preregistration.json'));
    assert.ok(item, 'EXP 015 is listed');
    assert.match(item, /its results are withheld by <a href="\.\.\/data\/telemetry-truth\/amendment-01\.json">an amendment<\/a> dated <time datetime="2026-12-13">2026-12-13<\/time>, so nothing it measured is published\./);
    assert.doesNotMatch(item, /no result is published yet|measurement window/);
  }
});

test('the EXP 015 record page lists its amendment with its own title and date', () => {
  const amendments = amendmentsBeside('data/telemetry-truth/preregistration.json', 'site');
  assert.deepEqual(amendments, [{ href: 'data/telemetry-truth/amendment-01.json', label: 'Amendment 01', date: '2026-12-13', title: amendment.title }]);
  const entry = { id: 'EXP 015', title: prereg.experiment.title, href: 'data/telemetry-truth/preregistration.json', stage: 'Pre-registered · 1 amendment', status: 'x' };
  const html = renderRecordPage({ entry, slug: 'telemetry-truth', record: prereg, bytes: readFileSync(`${dir}/preregistration.json`), links: { site: entry.href }, amendments });
  assert.ok(html.includes('<h2 id="record-amendments-title">Its amendment</h2>'));
  assert.ok(html.includes(`<a href="../../data/telemetry-truth/amendment-01.json">Amendment 01 (JSON)</a>, dated 2026-12-13: ${amendment.title}.</li>`));
  const none = renderRecordPage({ entry, slug: 'telemetry-truth', record: prereg, bytes: readFileSync(`${dir}/preregistration.json`), links: { site: entry.href } });
  assert.ok(!none.includes('record-amendments-title'), 'a record with no amendment gets no section');
});

test('the updates feed links the EXP 015 amendment itself, not the pre-registration whose promise it withdraws', () => {
  const feed = JSON.parse(readFileSync('site/data/updates.json', 'utf8'));
  const entry = feed.updates.find(u => u.key === 'exp-015-amendment-01');
  assert.ok(entry, 'the amendment is in the feed');
  assert.equal(entry.href, 'data/telemetry-truth/amendment-01.json');
  for (const [page, up] of [['site/index.html', './'], ['site/updates/index.html', '../']]) {
    const item = readFileSync(page, 'utf8').split('<li class="update-item"').find(li => li.includes('AMENDMENT · EXP 015'));
    assert.ok(item?.includes(`<a href="${up}data/telemetry-truth/amendment-01.json">`), `${page} links the amendment`);
  }
});

test('the amendment names the single-broker results it withholds alongside the per-broker comparisons', () => {
  assert.doesNotMatch(amendment.why, /every result it computes is a per-broker comparison/);
  assert.match(amendment.why, /two results about a single broker alone/);
  assert.match(amendment.why, /does not by itself cover the two single-broker results/);
});
