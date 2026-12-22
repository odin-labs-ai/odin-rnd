import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASSERTS, blockText, fillClaim, frontierBlock, HOME_MARKER, num, pageLinks, placeHomeProof, renderEvidence, renderLabPages, planProblem, quotedIn, renderLabProof, renderOpening, renderProviderEconomics, siteReader, statesNumber } from './lab-pages.mjs';
import { checkHomeProof } from './number-provenance.mjs';
import { checkPage, recordProblem } from './number-provenance.mjs';
import { createHash } from 'node:crypto';
import { checkPages, loadTerms } from './provider-terms.mjs';

// The provider-economics and evidence pages (vp-grow-odin-r-d bundle-3 WO-01, WO-03). `pnpm test` runs before
// `pnpm build`, so these render in memory from site/ (and from fixtures) and never read dist/. dist/data/ is a copy
// of site/data/, so the provenance check reads the records from site/ here.

const rendered = renderLabPages();
const readSite = path => (existsSync(join('site', path)) ? readFileSync(join('site', path), 'utf8') : null);

test('every lab page renders from the committed records and passes the number-provenance check', () => {
  const minimumSourced = { 'provider-economics': 10, evidence: 10, providers: 0, 'provider-brief': 10, 'one-pager': 8 };
  assert.deepEqual(Object.keys(rendered).sort(), Object.keys(minimumSourced).sort());
  for (const [page, html] of Object.entries(rendered)) {
    assert.deepEqual(checkPage(`${page}/index.html`, html, { readData: readSite, recordProblem: (path, raw) => recordProblem(path, raw) }), [], page);
    const sourced = (html.match(/data-source="/g) ?? []).length;
    if (minimumSourced[page] === 0) assert.equal(sourced, 0, `${page} shows no number`); else assert.ok(sourced >= minimumSourced[page], `${page} shows sourced numbers`);
  }
});

test('no broker is named next to a number without leave in provider-terms.json', () => {
  const problems = checkPages(Object.entries(rendered).map(([page, html]) => ({ file: page, html })), loadTerms());
  assert.deepEqual(problems, []);
});

test('the pages carry no third-party image or logo', () => {
  for (const [page, html] of Object.entries(rendered)) {
    const imgs = [...html.matchAll(/<img\b[^>]*\bsrc="([^"]*)"/g)].map(m => m[1]);
    // The lab's own agent-space stills (one-pager/) are first-party images, not a logo or a third party's.
    assert.deepEqual(imgs.filter(src => src !== '../assets/odin-logo.svg' && !src.startsWith('../assets/agent-space/')), [], page);
    assert.doesNotMatch(html, /double\s?word/i, `${page} names no lead without a record`);
    // Brokers whose terms are under review appear only by letter; orq has no record on these pages at all.
    assert.doesNotMatch(html, /eu\s?router|requesty|\borq\b/i, `${page} names no broker without leave`);
  }
});

test('the evidence page lists what is not measured yet: at least routing savings, negotiated prices and partnerships', () => {
  const notMeasured = rendered.evidence.slice(rendered.evidence.indexOf('id="not-measured"'));
  for (const phrase of ["routing saves money against a fixed-model baseline", 'negotiated better prices', 'provider partnerships', "cost estimates match what the brokers bill"]) assert.ok(notMeasured.includes(phrase), phrase);
});

test('the pages are in the sitemap and linked from the home page, the methods page or provider economics', () => {
  const sitemap = readFileSync('site/sitemap.xml', 'utf8');
  for (const page of ['provider-economics', 'evidence', 'providers']) {
    assert.match(sitemap, new RegExp(`<loc>https://odin-labs-ai\\.github\\.io/odin-rnd/${page}/</loc>`), page);
    if (page === 'providers') { assert.match(rendered['provider-economics'], /href="\.\.\/providers\/"/, 'provider economics links the providers page'); continue; }
    assert.match(readFileSync('site/index.html', 'utf8'), new RegExp(`href="${page}/"`), `home links ${page}`);
    assert.match(readFileSync('site/methods/index.html', 'utf8'), new RegExp(`href="\\.\\./${page}/"`), `methods links ${page}`);
  }
});

// A fixture site: experiment alpha has results, beta has only a pre-registration, and the probe has one week.
const made = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
function fixture({ betaResults = false } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'lab-pages-'));
  made.push(repo);
  const root = join(repo, 'site');
  const put = (path, value, base = root) => { mkdirSync(join(base, path, '..'), { recursive: true }); writeFileSync(join(base, path), typeof value === 'string' ? value : JSON.stringify(value)); };
  // A frozen pre-registration: published under data/ and committed under experiments/ with its sha256 (quoteProblem).
  const frozen = (slug, record) => {
    const prereg = JSON.stringify(record);
    put(`data/${slug}/preregistration.json`, prereg);
    put(`experiments/${slug}/preregistration.json`, prereg, repo);
    put(`experiments/${slug}/preregistration.sha256`, createHash('sha256').update(prereg).digest('hex') + '  preregistration.json\n', repo);
  };
  // A measured experiment record is bound to its experiment folder and frozen pre-registration (recordProblem).
  frozen('alpha', { experiment: { id: 'EXP 901', title: 'Alpha question?' } });
  const results = JSON.stringify({ kind: 'odin-rnd.results', slug: 'alpha', preregistration: 'experiments/alpha/preregistration.json', n: 7 });
  put('data/alpha/results.json', results);
  put('experiments/alpha/results.json', results, repo);
  put('data/stray/results.json', { kind: 'odin-rnd.results', slug: 'stray', savings: 0.4 });
  frozen('beta', { experiment: { id: 'EXP 902', title: 'Beta question?' }, window: { from: '2026-11-01T00:00:00Z', to: '2026-11-08T00:00:00Z' } });
  if (betaResults) put('data/beta/results.json', { n: 3 });
  put('data/provider-terms.json', JSON.parse(readFileSync('site/data/provider-terms.json', 'utf8')));
  put('data/broker-probe/2026-W43.json', JSON.parse(readFileSync('site/data/broker-probe/2026-W43.json', 'utf8')));
  put('data/provider-economics.json', { series: [{ slug: 'alpha' }, { slug: 'beta' }, { slug: null, title: 'Gamma question?', status: 'Not pre-registered yet.' }] });
  return { root, read: siteReader(root), frozen };
}

// Titles are quoted from the frozen pre-registration as <cite data-quote=…>; these assertions read the plain text.
const plain = html => html.replace(/<cite data-quote="[^"]*">([^<]*)<\/cite>/g, '$1');

test('an experiment with results is published; one without is listed as not yet published, with its window', () => {
  const { read } = fixture();
  const html = renderProviderEconomics(read, ['2026-W43']);
  assert.match(html, /<cite data-quote="data\/alpha\/preregistration\.json#\/experiment\/title">Alpha question\?<\/cite>/);
  const [published, pending] = plain(html).split('id="not-yet"');
  assert.match(published, /EXP 901: Alpha question\?/);
  assert.match(published, /href="\.\.\/data\/alpha\/results\.json"/);
  assert.doesNotMatch(published, /EXP 902/);
  assert.match(pending, /EXP 902: Beta question\?<\/strong> <a href="\.\.\/data\/beta\/preregistration\.json">Pre-registered<\/a>; no result is published yet\./);
  assert.match(pending, /<time datetime="2026-11-01T00:00:00Z">2026-11-01<\/time> to <time datetime="2026-11-08T00:00:00Z">2026-11-08<\/time>/);
  assert.match(pending, /Gamma question\?/);
  assert.doesNotMatch(pending, /EXP 901/);
  // The not-yet list is exactly the series entries without a results record.
  assert.equal((pending.match(/<li>/g) ?? []).length, 2);
});

test('a planned experiment shows its fallback until its pre-registration is published, then becomes a normal entry', () => {
  const { read, root, frozen } = fixture();
  const config = { series: [{ slug: 'gamma', unregistered: { title: 'Gamma question?', status: 'Not pre-registered yet.' } }] };
  const withConfig = r => Object.assign(path => (path === 'data/provider-economics.json' ? config : r(path)), r);
  assert.match(renderProviderEconomics(withConfig(read), ['2026-W43']), /Gamma question\?<\/strong> Not pre-registered yet\./);
  frozen('gamma', { experiment: { id: 'EXP 903', title: 'Gamma, frozen?' } });
  const html = plain(renderProviderEconomics(withConfig(siteReader(root)), ['2026-W43']));
  assert.match(html, /EXP 903: Gamma, frozen\?<\/strong> <a href="\.\.\/data\/gamma\/preregistration\.json">Pre-registered<\/a>/);
  assert.doesNotMatch(html, /Not pre-registered yet/);
});

test('on /evidence/ the router-arm item drops its "not pre-registered" fallback once the pre-registration exists', () => {
  // EXP 018's pre-registration is on main (#60); "before" hides it, "after" is the committed site.
  const site = siteReader();
  const without = Object.assign(path => (path === 'data/router-arm/preregistration.json' ? null : site(path)), site);
  const before = renderEvidence(without), after = plain(renderEvidence(site));
  assert.match(before, /Not pre-registered yet\./);
  assert.doesNotMatch(after, /Not pre-registered yet/);
  assert.doesNotMatch(after, /assumes its baseline/);
  // The item names whichever EXP 018 record is committed: the results record once it exists, else the pre-registration.
  if (existsSync('site/data/router-arm/results.json')) {
    assert.match(after, /EXP 018, “Does routing by our own rulebook beat one fixed model on real tasks\?”: Results are published: <a href="\.\.\/data\/router-arm\/results\.json">the record<\/a>\./);
  } else {
    assert.match(after, /EXP 018, “Does routing by our own rulebook beat one fixed model on real tasks\?”: <a href="\.\.\/data\/router-arm\/preregistration\.json">Pre-registered<\/a>; no result is published yet\./);
  }
});

test('when a pre-registered experiment gains results, it moves to the published block without a page edit', () => {
  const { read } = fixture({ betaResults: true });
  const [published, pending] = plain(renderProviderEconomics(read, ['2026-W43'])).split('id="not-yet"');
  assert.match(published, /EXP 902: Beta question\?/);
  assert.match(published, /href="\.\.\/data\/beta\/results\.json"/);
  assert.doesNotMatch(pending, /EXP 902/);
});

test('a number may only come from an experiment record, never from page configuration', () => {
  const { read } = fixture();
  assert.match(num(read, 'data/alpha/results.json#/n', 'int'), /data-source="data\/alpha\/results\.json#\/n" data-format="int">7<\/a>/);
  assert.throws(() => num(read, 'data/provider-economics.json#/series', 'int'), /only come from an experiment record/);
  assert.throws(() => num(read, 'data/alpha/results.json#/missing', 'int'), /does not resolve/);
  assert.throws(() => num(read, 'data/stray/results.json#/savings', 'pct'), /not byte for byte experiments\/stray/, 'a results file without an experiment behind it');
  assert.throws(() => num(read, 'data/beta/preregistration.json#/window', 'int'), /only come from an experiment record/, 'a pre-registration holds planned values');
  assert.throws(() => num(path => ({ n: 1 }), 'data/alpha/results.json#/n', 'int'), /cannot check records/, 'a reader without the record check is refused');
});

test('a claim whose text holds a digit, or names a value it does not define, is refused', () => {
  const { read } = fixture();
  assert.throws(() => fillClaim(read, { id: 'x', text: 'Saves 40 percent.' }), /states a number/);
  assert.throws(() => fillClaim(read, { id: 'x', text: 'Saves \uff14\uff10 percent.' }), /states a number/, 'full-width digits');
  assert.throws(() => fillClaim(read, { id: 'x', text: 'In its two counted runs.' }), /states a number/, 'a number word');
  assert.throws(() => fillClaim(read, { id: 'x', text: 'Caught {n}.' , values: {} }), /no value for \{n\}/);
  assert.match(fillClaim(read, { id: 'x', text: 'Caught {n}.', values: { n: { source: 'data/alpha/results.json#/n', format: 'int' } } }), />7<\/a>\./);
});

test('a comparison sentence is checked against its record', () => {
  const read = path => ({ 'data/x/results.json': { seats: [{ ci: [0.3, 0.5] }, { ci: [0.4, 0.6] }, { ci: [0.55, 0.7] }] } })[path];
  assert.equal(ASSERTS['intervals-overlap'](read, { source: 'data/x/results.json#/seats', field: 'ci' }), 'some intervals do not overlap');
  const ok = path => ({ 'data/x/results.json': { seats: [{ ci: [0.3, 0.5] }, { ci: [0.4, 0.6] }] } })[path];
  assert.equal(ASSERTS['intervals-overlap'](ok, { source: 'data/x/results.json#/seats', field: 'ci' }), null);
  const config = JSON.parse(readFileSync('site/data/evidence.json', 'utf8'));
  const broken = { ...config, claims: [{ ...config.claims[0], asserts: [{ kind: 'no-such-check' }] }] };
  const read2 = path => (path === 'data/evidence.json' ? broken : siteReader()(path));
  assert.throws(() => renderEvidence(read2), /unknown assertion 'no-such-check'/);
  const seats = path => ({ 'data/x/results.json': { seats: [{ cost: 0.01, caught: 30 }, { cost: 0.0005, caught: 29 }, { cost: 0.08, caught: 31 }] } })[path];
  const at = { source: 'data/x/results.json#/seats', field: 'cost' };
  assert.equal(ASSERTS['min-at'](seats, { ...at, index: 1 }), null);
  assert.match(ASSERTS['min-at'](seats, { ...at, index: 0 }), /does not have the smallest/);
  assert.equal(ASSERTS['max-at'](seats, { ...at, index: 2 }), null);
  assert.match(ASSERTS['max-at'](seats, { ...at, index: 1 }), /does not have the largest/);
  assert.equal(ASSERTS['spread-greater'](seats, { source: at.source, wide: 'cost', narrow: 'caught', by: 10 }), null);
  assert.match(ASSERTS['spread-greater'](seats, { source: at.source, wide: 'caught', narrow: 'cost' }), /is not more than/);
});

// renderClaims checks a claim's limit with statesNumber, defined and exported by lab-pages.mjs itself (imported above).
test('a claim whose limit states a number is refused; a limit in words renders', () => {
  assert.equal(typeof statesNumber, 'function');
  const config = JSON.parse(readFileSync('site/data/evidence.json', 'utf8'));
  const site = siteReader();
  const withLimit = limit => Object.assign(path => (path === 'data/evidence.json' ? { ...config, claims: [{ ...config.claims[0], limit }] } : site(path)), { recordProblem: site.recordProblem, quoteProblem: site.quoteProblem });
  assert.throws(() => renderEvidence(withLimit('Only 3 runs were counted.')), /its limit must be words/, 'a digit');
  assert.throws(() => renderEvidence(withLimit('Only three runs were counted.')), /its limit must be words/, 'a number word');
  assert.throws(() => renderEvidence(withLimit('  ')), /its limit must be words/, 'a blank limit');
  assert.match(renderEvidence(withLimit('Only the counted runs.')), /<strong>Limit:<\/strong> Only the counted runs\./);
});

test('a model name is the key its counts are read under, so a name and its numbers cannot drift apart', () => {
  const read = siteReader();
  assert.equal(fillClaim(read, { id: 'k', text: '{m}', values: { m: { source: 'data/broker-probe/2026-W43.json#/brokers/openrouter/models/gpt-4o-mini', format: 'key' } } }), '<code>gpt-4o-mini</code>');
  assert.throws(() => fillClaim(read, { id: 'k', text: '{m}', values: { m: { source: 'data/broker-probe/2026-W43.json#/brokers/openrouter/models/no-such-model', format: 'key' } } }), /does not resolve/);
  const probe = JSON.parse(readFileSync('site/data/evidence.json', 'utf8')).claims.find(c => c.id === 'probe-openrouter');
  for (const [m, n] of [['modelA', ['okA', 'nA', 'mmA', 'fiveA']], ['modelB', ['okB', 'nB', 'mmB', 'fiveB']]]) {
    assert.equal(probe.values[m].format, 'key');
    for (const k of n) assert.ok(probe.values[k].source.startsWith(probe.values[m].source + '/'), `${k} is read under ${m}`);
  }
});

test('the EXP 017 scatter refuses a cost it cannot place on a log scale', () => {
  const read = siteReader();
  const e = { results: JSON.parse(readFileSync('site/data/review-frontier/results.json', 'utf8')) };
  e.results.seats[1].costPerReviewUsd = 0;
  assert.throws(() => frontierBlock(read, e, 'journal/review-frontier-results.html'), /positive cost per review/);
});

test('page configuration holds no number that is shown: claim texts and not-measured items are digit-free', () => {
  const config = JSON.parse(readFileSync('site/data/evidence.json', 'utf8'));
  for (const c of config.claims) assert.equal(statesNumber(c.text), false, c.id);
  for (const n of config.notMeasured) assert.equal(statesNumber(`${n.claim} ${n.why ?? ''} ${n.planned ?? ''}`), false, n.claim);
  const series = JSON.parse(readFileSync('site/data/provider-economics.json', 'utf8')).series;
  for (const s of series) assert.equal(statesNumber(`${s.title ?? ''} ${s.status ?? ''}`), false, s.title ?? s.slug);
});

// The home proof strip, on the real render path: placed at the marker, its links root-relative (no ../ from the home
// page), and passing the home strip check against the committed records.
test('the home proof strip renders from lab-proof.json with root-relative links and passes the strip check', () => {
  const home = placeHomeProof(`<html><body><!--FAILOVER_FIGURE--><section id="findings"><ol>${HOME_MARKER}</ol></section></body></html>`);
  assert.ok(!home.includes(HOME_MARKER));
  const findings = [...home.matchAll(/<li id="proof-[^"]+">([\s\S]*?)<\/li>/g)].map(match => match[1]);
  assert.equal(findings.length, 3);
  for (const finding of findings) {
    assert.doesNotMatch(finding, /<details\b|\shidden\b/, 'the measurement, limit and source links are visible');
    assert.match(finding, /<h3 class="lab-finding">[^<]*<a class="lab-num"[^>]+data-source=/, 'the headline names a record-bound measurement');
    assert.match(finding, /class="lab-limit"/);
    assert.match(finding, /class="lab-source"[\s\S]+href="journal\/[^"]+"[\s\S]+href="data\/[^"]+\/results\.json"/);
  }
  const hrefs = [...home.matchAll(/href="([^"]*)"/g)].map(m => m[1]);
  assert.ok(hrefs.length >= 6, 'the strip links its numbers and sources');
  assert.deepEqual(hrefs.filter(h => h.startsWith('../')), [], 'no ../ link on the home page');
  for (const h of hrefs) assert.ok(existsSync(join('site', h.split('#')[0])), `${h} exists in site/`);
  assert.deepEqual(checkHomeProof(home, { readData: readSite, recordProblem: (path, raw) => recordProblem(path, raw) }), []);
  assert.ok((home.match(/data-source="/g) ?? []).length >= 8);
  assert.throws(() => placeHomeProof('<p>no marker</p>'), /exactly once/);
  assert.match(renderLabProof(siteReader(), '../'), /href="\.\.\/data\//);
});

test('a home claim with a fragment checks the plan on its underlying result record', () => {
  const read = siteReader();
  const render = () => renderLabProof(read, '', { plain: true });
  const expected = render();
  const claim = read('data/lab-proof.json').claims.find(c => c.id === 'proof-review-cost');
  const result = read(claim.record);
  claim.record += '#/seats/1/falseAlarms';
  assert.equal(render(), expected);
  for (const key of Object.keys(result)) if (key.startsWith('preregistration')) delete result[key];
  assert.throws(render, /proof-review-cost reads a record with no pre-registration/);
});

// The #262 proof guards (f337dac), re-cut onto planProblem (review be20adea NEW-P1): only what that check did not
// already refuse is tested here.
test('a proof claim refuses a wrong field beside a valid one, another experiment\'s plan, and a placeholder published plan', () => {
  const results = 'data/review-frontier/results.json', broker = 'data/broker-same-model/results.json';
  const rejected = id => new RegExp(`claim ${id} reads a record with no pre-registration`);
  const cases = [
    ['proof-review-cost', results, r => { r.preregistrationSha256 = '0'.repeat(64); }, /preregistrationSha256 is not the sha256 of data\/review-frontier\/preregistration\.json/, 'a correct pointer never excuses a wrong hash'],
    ['proof-brokers', broker, r => { r.preregistration = 'experiments/elsewhere/preregistration.json'; }, /preregistration experiments\/elsewhere\/preregistration\.json is not a committed file/, 'a valid pin never excuses a wrong pointer'],
    ['proof-brokers', broker, r => { r.preregistration = 'experiments/review-frontier/preregistration.json'; }, /is not this record's own experiments\/broker-same-model\/preregistration\.json/, 'a valid pin never excuses another experiment\'s plan'],
    ['proof-brokers', broker, r => { r.preregistration = null; }, /preregistration is null/, 'an explicit empty pointer cannot be excused by a valid pin'],
  ];
  for (const [id, path, edit, pattern, message] of cases) {
    const read = siteReader();
    edit(read(path));
    assert.match(read.planProblem(path) ?? 'accepted', pattern, message);
    assert.throws(() => renderLabProof(read, '../'), rejected(id), message);
  }
  assert.match(planProblem({ preregistration: 'experiments/review-frontier/preregistration.json' }, 'data/review-frontier/other.json'), /is not a data\/<slug>\/results\.json record/);
  // The plan published beside the record must exist and be the experiment's frozen, written pre-registration.
  const repo = mkdtempSync(join(tmpdir(), 'lab-plan-'));
  try {
    const record = { preregistration: 'experiments/review-frontier/preregistration.json' };
    const site = join(repo, 'site'), plan = join(repo, 'experiments', 'review-frontier');
    mkdirSync(join(site, 'data', 'review-frontier'), { recursive: true });
    mkdirSync(plan, { recursive: true });
    const commit = text => {
      writeFileSync(join(plan, 'preregistration.json'), text);
      writeFileSync(join(plan, 'preregistration.sha256'), `${createHash('sha256').update(text).digest('hex')}  preregistration.json\n`);
    };
    commit(readFileSync('experiments/review-frontier/preregistration.json', 'utf8'));
    assert.match(planProblem(record, results, site, repo) ?? 'accepted', /no data\/review-frontier\/preregistration\.json is published beside it/, 'a pointer needs its plan published beside the record');
    writeFileSync(join(site, results.replace('results', 'preregistration')), '{}');
    assert.match(planProblem(record, results, site, repo) ?? 'accepted', /is not byte for byte experiments\/review-frontier\/preregistration\.json/, 'the published plan is the committed one');
    commit('{"status":"none"}');
    assert.match(planProblem(record, results, site, repo) ?? 'accepted', /is not byte for byte/);
    writeFileSync(join(site, results.replace('results', 'preregistration')), '{"status":"none"}');
    assert.match(planProblem(record, results, site, repo) ?? 'accepted', /data\/review-frontier\/preregistration\.json is not a written pre-registration of review-frontier/, 'the correct pointer cannot turn a placeholder document into a written plan');
    const real = readFileSync('experiments/review-frontier/preregistration.json', 'utf8');
    commit(real);
    writeFileSync(join(site, results.replace('results', 'preregistration')), real);
    assert.equal(planProblem(record, results, site, repo), null, 'the real plan, committed and published, passes');
  } finally { rmSync(repo, { recursive: true, force: true }); }
  // Numeric evidence on the committed broker record, edited in place.
  const edited = edit => { const read = siteReader(); edit(read(broker)); return () => renderLabProof(read, '../'); };
  const notMeasured = /\/B: its billed-to-list median and range are not a measured range holding the median/;
  assert.throws(edited(r => { for (const arm of Object.values(r.perArm)) { arm.perBroker.B.billedToListMedian = [2]; arm.perBroker.B.billedToListRange[0] = [2]; } }), notMeasured, 'arrays must not prove above-list billing');
  assert.throws(edited(r => { for (const arm of Object.values(r.perArm)) arm.perBroker.B.billedToListRange[1] = 0.5; }), notMeasured, 'an upper endpoint below list cannot prove every priced call was above list');
  assert.throws(edited(r => { Object.values(r.perArm)[0].perBroker.A.billedToListRange = [1, 1, 2]; }), /\/A: did not bill list price on every priced call/, 'a third endpoint cannot be ignored for an at-list broker');
  const spreads = siteReader();
  for (const arm of Object.values(spreads(broker).perArm)) arm.rate.spread = null;
  assert.match(ASSERTS['equal-across'](spreads, { source: `${broker}#/perArm`, path: ['rate', 'spread'] }) ?? 'accepted', /rate\/spread is not a measured number in every entry/, 'two absent spreads cannot prove an equal measured spread');
});

test('a pre-registration key that is present but empty, unknown or unverifiable is not plan evidence (review be20adea NEW-P1)', () => {
  const claims = siteReader()('data/lab-proof.json').claims;
  const byPath = id => claims.find(c => c.id === id).record.split('#')[0];
  // The committed records each carry a recognised field a committed file confirms.
  for (const c of claims) assert.equal(siteReader().planProblem(c.record.split('#')[0]), null, c.id);
  const cases = [
    ['proof-review-cost', r => { r.preregistration = null; }, /preregistration is null, not experiments\/<slug>\/preregistration\.json/],
    ['proof-review-cost', r => { r.preregistration = ''; }, /preregistration is "", not/],
    ['proof-review-cost', r => { r.preregistration = 'experiments/nope/preregistration.json'; }, /preregistration experiments\/nope\/preregistration\.json is not a committed file/],
    ['proof-review-cost', r => { delete r.preregistration; r.preregistrationNote = 'planned'; }, /carries no preregistration or preregistrationSha256/],
    ['proof-brokers', r => { r.preregistrationSha256 = null; }, /preregistrationSha256 is null, not a sha256/],
    ['proof-brokers', r => { r.preregistrationSha256 = '0'.repeat(64); }, /preregistrationSha256 is not the sha256 of data\/broker-same-model\/preregistration\.json/],
  ];
  for (const [id, edit, pattern] of cases) {
    const read = siteReader();
    edit(read(byPath(id)));
    assert.match(read.planProblem(byPath(id)), pattern, `${id}: ${pattern}`);
    assert.throws(() => renderLabProof(read, '', { plain: true }), new RegExp(`claim ${id} reads a record with no pre-registration`), `${id}: ${pattern}`);
  }
  // A reader that cannot check the files is refused, never trusted.
  const bare = path => siteReader()(path);
  assert.throws(() => renderLabProof(bare, '', { plain: true }), /cannot check pre-registrations/);
});

test('billed-above-list needs a measured range holding the median, and equal-across needs measured numbers (review be20adea item 49)', () => {
  const arms = perBroker => ({ 'r.json': { perArm: { sonnet: { perBroker } } } });
  const reader = data => path => data[path] ?? null;
  const atList = { billedToListMedian: 1, billedToListRange: [1, 1] };
  const a = { source: 'r.json#/perArm', atList: ['A', 'C'], above: 'B' };
  const check = B => ASSERTS['billed-above-list'](reader(arms({ A: atList, B, C: atList })), a);
  assert.equal(check({ billedToListMedian: 1.1, billedToListRange: [1.1, 1.1] }), null);
  assert.equal(check({ billedToListMedian: 1.5, billedToListRange: [1.2, 2] }), null);
  for (const B of [
    { billedToListMedian: 2, billedToListRange: [2, 0.5] }, // inverted range
    { billedToListMedian: 3, billedToListRange: [1.2, 2] }, // median outside the range
    { billedToListMedian: 1.5, billedToListRange: [1.2] },
    { billedToListMedian: 1.5, billedToListRange: [1.2, null] },
    { billedToListMedian: '1.5', billedToListRange: [1.2, 2] },
    { billedToListRange: [1.2, 2] },
  ]) assert.match(check(B) ?? 'accepted', /sonnet\/B: its billed-to-list median and range are not a measured range holding the median/, JSON.stringify(B));
  assert.match(check({ billedToListMedian: 1, billedToListRange: [1, 1.2] }), /did not bill above list price on every priced call/);
  const equal = values => ASSERTS['equal-across'](reader({ 'e.json': { perArm: Object.fromEntries(values.map((v, i) => [`arm${i}`, { rate: { spread: v } }])) } }), { source: 'e.json#/perArm', path: ['rate', 'spread'] });
  assert.equal(equal([0.1, 0.1]), null);
  for (const values of [[null, null], [undefined, undefined], ['x', 'x'], [NaN, NaN], [0.1, null]])
    assert.match(equal(values) ?? 'accepted', /rate\/spread is not a measured number in every entry/, JSON.stringify(values));
  assert.match(equal([0.1, 0.2]), /rate\/spread differs: 0\.1, 0\.2/);
  // The committed claims still pass with their real records.
  assert.match(renderLabProof(siteReader(), '../'), /href="\.\.\/data\//);
});

test('intervals-overlap needs measured, ordered intervals: [null, null] does not overlap anything (H4 residual beside item 49)', () => {
  const overlap = ivs => ASSERTS['intervals-overlap'](path => (path === 'i.json' ? { seats: ivs.map(ci => ({ ci })) } : null), { source: 'i.json#/seats', field: 'ci' });
  assert.equal(overlap([[0.1, 0.3], [0.2, 0.4]]), null);
  assert.equal(overlap([[0.2, 0.2], [0.1, 0.3]]), null, 'a point interval inside another overlaps');
  assert.equal(overlap([[0.1, 0.2], [0.3, 0.4]]), 'some intervals do not overlap');
  for (const ivs of [
    [[null, null], [null, null]], // Math.max(null, null) = 0 <= Math.min(null, null) = 0 passed
    [[null, 0.5], [0.1, 0.4]], // a missing low end read as 0
    [[0.1, 0.4], [undefined, undefined]],
    [['0.1', '0.3'], [0.2, 0.4]],
    [[NaN, NaN], [0.1, 0.2]],
    [[0.1, Infinity], [0.2, 0.4]],
    [[0.3, 0.1], [0.0, 0.5]], // inverted
  ]) assert.match(overlap(ivs) ?? 'accepted', /is not a measured interval \[low, high\]/, JSON.stringify(ivs));
  for (const ivs of [[[0.1, 0.3]], [[0.1, 0.3], [0.2]], [[0.1, 0.3], 0.2]]) assert.equal(overlap(ivs), 'no intervals to compare', JSON.stringify(ivs));
  assert.equal(ASSERTS['intervals-overlap'](() => ({ seats: { a: 1 } }), { source: 'i.json#/seats', field: 'ci' }), 'no intervals to compare', 'a pointer that is not a list');
  // The committed claims that use it (data/review-frontier/results.json caughtCI) still pass.
  assert.match(renderLabProof(siteReader(), '../'), /href="\.\.\/data\//);
});

// The home page's descriptions (name, og, twitter) are what a link preview shows. Each that speaks of publishing results
// must carry the closed-door exception, so no preview claims blanket publication (refute 2026-10-24, PR #70).
test('home descriptions never claim blanket publication without the closed-door clause', () => {
  const head = readFileSync('site/index.html', 'utf8').split('</head>')[0];
  const get = attr => head.match(new RegExp(`<meta ${attr}="([^"]*)"`))?.[1];
  const descriptions = { name: get('name="description" content'), og: get('property="og:description" content'), twitter: get('name="twitter:description" content') };
  for (const [key, text] of Object.entries(descriptions)) {
    assert.ok(text, `${key} description exists`);
    if (/publish/i.test(text)) assert.match(text, /closed-door work stays private/i, `${key} description pairs publication with the closed-door exception`);
    assert.doesNotMatch(text, /every experiment (?:is )?published|results published whatever they show/i, `${key} description makes no blanket claim`);
  }
  assert.equal(descriptions.og, descriptions.twitter, 'og and twitter descriptions are identical');
});

// An opening's quote is found only where its ends are not glued to more digits (PR #371 review): '2 tests passing' is
// not found on a page that says '12 tests passing' or '1.2 tests passing'.
test('an opening quote whose leading digit is glued to a preceding digit or decimal point on the page is refused', () => {
  const opening = { short: 'We asked a plain question. The answer was plain too.', found: [[{ quote: '2 tests passing' }]], why: 'It helps you choose.', limit: 'Our own cases.' };
  const render = pageText => renderOpening(() => ({}), 'journal/x.html', opening, { pageText, up: '../' });
  assert.throws(() => render('The run had 12 tests passing.'), /the page no longer says "2 tests passing"/);
  assert.throws(() => render('The run had 1.2 tests passing.'), /the page no longer says "2 tests passing"/);
  assert.match(render('The run had 2 tests passing.'), /2 tests passing/);
  assert.match(render('Of 12 runs, 2 tests passing.'), /2 tests passing/, 'a later standalone occurrence still counts');
});

// A number quoted without the sign, currency mark or range it follows would state another number.
test('a quote that starts with a number is found only after a word, the listed punctuation or an opening mark', () => {
  for (const mark of ['−', '- ', '+', '±', '∓', '$', '€ ', '\u{1E2FF} ', '1-', '1–', '1‒', '1.', '−(', '– ', '~', '<', '&minus;', '&minus; ', '&pound ', '&#x20AC ', '− (', '$ (', '− “']) assert.equal(quotedIn(`It moved ${mark}2 percent.`, '2 percent'), false, mark);
  for (const text of ['2 percent.', 'It moved 2 percent.', 'It moved (2 percent).', 'Result: 2 percent.', '−2 percent, then 2 percent.']) assert.equal(quotedIn(text, '2 percent'), true, text);
  assert.equal(quotedIn('It moved −2 percent.', '−2 percent'), true, 'a quote that carries its own sign');
  assert.equal(quotedIn('It moved 1.5 percent.', '.5 percent'), false, 'a quote that starts inside a number');
  assert.equal(quotedIn('It moved 1.2 percent.', 'It moved 1.'), false, 'a quote that ends inside a number');
  for (const [text, quote] of [['1.\uFF12 percent', '1.'], ['2\uFF13 percent', '2'], ['2.\uFF13 percent', '2']]) assert.equal(quotedIn(text, quote), false, `${text}: a digit in another script`);
  assert.equal(quotedIn('It moved 1. Then it stopped.', 'It moved 1.'), true, 'a full stop after a number');
  assert.equal(quotedIn('A re-run passed.', 'run passed'), true, 'words are not numbers');
});

// The number check reads each segment on its own, so a join may not make a new word or number.
test('an opening refuses segments that join inside a word or number', () => {
  const q = quote => ({ quote }), value = { value: { source: 'data/review-frontier/results.json#/spend/reviews', format: 'int' } };
  const why = segments => renderOpening(siteReader('site'), 'journal/x.html', { short: 'We asked. We answered.', found: ['It passed.'], why: segments, limit: 'Our own cases.' }, { pageText: 'It ran 2 of 6 tests. A . sign', up: '../' });
  for (const segments of [['t', 'wo tests passed.'], ['e\u0301', 'lan'], [q('2'), q('6')], ['It', q('ran')], [q('2'), value], [q('2'), '.', q('6')], [q('2'), ',', q('6')], [q('2'), q('.'), q('6')], [q('2'), '-', q('6')], ['−', q('2')], ['− ', q('2')], ['$', q('2')], [q('2'), 'x as many.']]) {
    assert.throws(() => why(segments), /joins the segment before it inside a word or number/, JSON.stringify(segments));
  }
  // A bracket in front of the number does not hide the sign before it.
  for (const quote of ['(2 percent)', '((2 percent))', '( 2 percent )']) assert.throws(() => renderOpening(siteReader('site'), 'journal/x.html', { short: 'We asked. We answered.', found: ['It passed.'], why: ['− ', q(quote)], limit: 'Our own cases.' }, { pageText: `It moved ${quote}.`, up: '../' }), /joins the segment before it inside a word or number/);
  for (const segments of [['It ran ', q('2'), ' tests.'], ['It ran', ' ', 'well.'], ['It ran (', q('2'), ').'], ['It ran ', q('2'), ', then ', value, '.']]) assert.ok(why(segments), JSON.stringify(segments));
  assert.throws(() => why([q('2 ')]), /white space at an end/);
});

// A plan/result link must be a real anchor: an href inside an HTML comment is not a link (PR #371 review).
test('pageLinks counts only <a> anchors outside HTML comments', () => {
  const rel = 'journal/result.html';
  const target = 'journal/plan.html';
  assert.equal(pageLinks('<p>See the plan.</p><!-- <a href="plan.html">the plan</a> -->', rel, target), false, 'a commented-out anchor is no link');
  assert.equal(pageLinks('<p>See <a class="x" href="plan.html">the plan</a>.</p>', rel, target), true, 'a real anchor is a link');
  for (const tag of ['script', 'style', 'title', 'textarea']) assert.equal(pageLinks(`<${tag}>const s = '<a href="plan.html">Plan</a>';</${tag}><p>none</p>`, rel, target), false, `an anchor inside <${tag}>`);
  const blob = 'https://github.com/odin-labs-ai/odin-rnd/blob/main/experiments/review-frontier/preregistration.json';
  assert.equal(pageLinks(`<!-- <a href="${blob}">the plan</a> -->`, rel, 'data/review-frontier/preregistration.json'), false, 'a commented-out GitHub anchor is no link');
  assert.equal(pageLinks(`<a href="${blob}">the plan</a>`, rel, 'data/review-frontier/preregistration.json'), true, 'a GitHub anchor is a link');
});

// blockText is text for analysis, never HTML, but no tag start may survive it (CodeQL
// js/incomplete-multi-character-sanitization on PR #371): the strip repeats until nothing changes, a '<' left after
// that becomes a space, and an escaped &lt; is decoded after that step and stays in the text.
test('blockText leaves no "<" from markup, and keeps a decoded &lt; as text', () => {
  assert.equal(blockText('<scr<script></script>ipt>x'), 'x', 'a tag rebuilt from fragments');
  assert.doesNotMatch(blockText('<sc<script></script>ript>alert(1)</script>y'), /</, 'a script tag rebuilt around a script');
  assert.doesNotMatch(blockText('x <script'), /</, 'an unclosed tag');
  assert.equal(blockText('a &lt; b'), 'a < b');
});
