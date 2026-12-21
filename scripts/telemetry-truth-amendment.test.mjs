// EXP 015 amendment 01 (2026-12-13): the results are withheld. The amendment is pinned, the frozen pre-registration is
// untouched, nothing measured is committed or stated, and the pages that listed EXP 015 as "no result yet" say instead
// that its results are withheld.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { experiment, isCalendarDate, renderEvidence, renderProviderBrief, siteReader, withheldBy } from './lab-pages.mjs';
import { amendmentsBeside, renderRecordPage } from './site-records.mjs';
import { BROKER_PATTERNS } from './provider-terms.mjs';
import { HOME_LATEST } from './updates.mjs';

const dir = 'experiments/telemetry-truth';
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const pinned = file => readFileSync(file, 'utf8').trim().split(/\s+/)[0];
/** Object keys that occur more than once in the same JSON object, read from the raw text (JSON.parse keeps only the last). */
export function duplicateKeys(text) {
  const dups = []; const stack = []; let i = 0;
  const str = () => { let s = ''; i++; while (text[i] !== '"') { if (text[i] === '\\') { s += text[i] + text[i + 1]; i += 2; } else s += text[i++]; } i++; return JSON.parse(`"${s}"`); };
  while (i < text.length) {
    const c = text[i];
    if (c === '{') { stack.push({ obj: true, keys: new Set(), expectKey: true }); i++; }
    else if (c === '[') { stack.push({ obj: false }); i++; }
    else if (c === '}' || c === ']') { stack.pop(); i++; }
    else if (c === ',') { const top = stack[stack.length - 1]; if (top?.obj) top.expectKey = true; i++; }
    else if (c === '"') {
      const top = stack[stack.length - 1]; const s = str();
      if (top?.obj && top.expectKey) { if (top.keys.has(s)) dups.push(s); top.keys.add(s); top.expectKey = false; }
    } else i++;
  }
  return dups;
}
const amendmentText = readFileSync(`${dir}/amendment-01/amendment.json`, 'utf8');
const amendment = JSON.parse(amendmentText);
const prereg = JSON.parse(readFileSync(`${dir}/preregistration.json`, 'utf8'));

/** A key or token split into words, so a compound like viaOpenRouter, openrouterShare or orq_share reads as separate words. */
const words = s => String(s).replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_\-./:\d]+/g, ' ');

/** Every key, string and number anywhere in a JSON value, with its JSON pointer: [{ at, kind, value }]. */
const leaves = (node, at = '', out = []) => {
  if (typeof node === 'string') out.push({ at, kind: 'string', value: node });
  else if (typeof node === 'number') out.push({ at, kind: 'number', value: node });
  else if (Array.isArray(node)) node.forEach((n, i) => leaves(n, `${at}/${i}`, out));
  else if (node && typeof node === 'object') {
    for (const [key, n] of Object.entries(node)) {
      out.push({ at: `${at}/${key}`, kind: 'key', value: key });
      leaves(n, `${at}/${key}`, out);
    }
  }
  return out;
};

// What in an amendment is not a measurement: its own number and schema version (by pointer, not by value), and inside
// any text its dates, experiment ids, file names, hashes and the word sha256 (also as part of a key such as
// preregistrationSha256).
const NOT_MEASURED = new Map([['/schemaVersion', 'number'], ['/amendment', 'string']]);
const strip = text => text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '').replace(/\bEXP \d{3}\b/g, '').replace(/\bamendment-\d{2}\b/g, '').replace(/\b[0-9a-f]{40,64}\b/g, '').replace(/sha256/gi, '');

/** Every way `doc` could state a measurement or name a broker: a digit left in a key or a string, any number, a broker named in a key or a string. */
const measurementsIn = doc => leaves(doc).flatMap(({ at, kind, value }) => {
  const problems = [];
  if (kind !== 'number') for (const [broker, pattern] of Object.entries(BROKER_PATTERNS)) if (pattern.test(value) || pattern.test(words(value))) problems.push(`${at} names ${broker}`);
  if (NOT_MEASURED.get(at) === kind && (kind === 'number' ? Number.isInteger(value) : /^\d{2}$/.test(value))) return problems;
  if (kind === 'number' || /\d/.test(strip(value))) problems.push(`${at} states a number: ${JSON.stringify(value)}`);
  return problems;
});

/** Every entry under `root` that is not a real directory (files, and links of any kind), at any depth, as a sorted list of root-relative paths. */
const filesUnder = root => readdirSync(root, { recursive: true }).map(String).filter(p => !lstatSync(join(root, p)).isDirectory()).map(p => relative(root, join(root, p)).split('\\').join('/')).sort();

// The only files EXP 015 has, in the repository and on the site: the frozen record, its pin, its analysis, the amendment.
const EXPECTED = {
  [dir]: ['amendment-01/amendment.json', 'amendment-01/amendment.sha256', 'analyse.mjs', 'preregistration.json', 'preregistration.sha256'],
  'site/data/telemetry-truth': ['amendment-01.json', 'preregistration.json'],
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
  // Exactly the expected files, at any depth: nothing such as amendment-01/rows.json or capture.jsonl beside them.
  for (const [where, files] of Object.entries(EXPECTED)) assert.deepEqual(filesUnder(where), files, `${where} holds only the record, its pin, its analysis and the amendment`);
  assert.deepEqual(measurementsIn(amendment), []);
});

test('the measurement scan reads keys and numbers, not only strings', () => {
  assert.deepEqual(measurementsIn({ ...amendment, fleetRatio: 1.25 }), ['/fleetRatio states a number: 1.25']);
  assert.deepEqual(measurementsIn({ ...amendment, changes: [{ ...amendment.changes[0], calls: 0 }] }), ['/changes/0/calls states a number: 0']);
  assert.deepEqual(measurementsIn({ ...amendment, schemaVersion: 1.25 }), ['/schemaVersion states a number: 1.25'], 'the schema version is allowed only as a whole number');
  assert.deepEqual(measurementsIn({ ...amendment, gapPct12: 'x' }), ['/gapPct12 states a number: "gapPct12"'], 'a digit in a key');
  const [broker, pattern] = Object.entries(BROKER_PATTERNS)[0];
  const name = [broker, broker.toLowerCase(), broker.toUpperCase()].find(n => pattern.test(n));
  assert.ok(name, `a key spelled like ${broker} is matched by its pattern`);
  const named = measurementsIn({ ...amendment, verdicts: { [name]: 'over' } });
  assert.ok(named.includes(`/verdicts/${name} names ${broker}`), `a broker named as a key: ${named}`);
  assert.ok(measurementsIn({ ...amendment, amendment: name }).some(p => p.includes(`names ${broker}`)), 'the amendment field is not exempt from the broker scan');
});

test('the amendment has no duplicate keys, so nothing can hide behind a later value', () => {
  assert.deepEqual(duplicateKeys(amendmentText), [], 'the committed amendment repeats no key in any object');
  assert.deepEqual(duplicateKeys(readFileSync('site/data/telemetry-truth/amendment-01.json', 'utf8')), [], 'the published site copy repeats no key either');
  const smuggled = amendmentText.replace('"changes"', '"changes": [{ "fleetRatio": 1.25 }], "changes"');
  assert.notEqual(smuggled, amendmentText, 'the probe edit applied');
  assert.deepEqual(duplicateKeys(smuggled), ['changes'], 'a duplicated key carrying a measurement is caught before parsing hides it');
  assert.deepEqual(duplicateKeys('{"a":{"b":1},"c":{"b":2},"s":"x\\"y","t":["a","a"]}'), [], 'the same key in different objects, escaped quotes and repeated array strings are not duplicates');
});

test('a broker named inside a compound key or token is still caught', () => {
  for (const name of ['viaOpenRouter', 'openrouterShare', 'orq_share', 'EUROUTER_RATE', 'requesty-ratio']) {
    const hits = measurementsIn({ ...amendment, verdicts: { [name]: 'over' } });
    assert.ok(hits.some(p => p.includes('names ')), `${name}: ${hits}`);
  }
  assert.deepEqual(measurementsIn({ ...amendment, verdicts: { orchestration: 'x', sourceShare: 'y' } }).filter(p => p.includes('names ')), [], 'ordinary words that merely contain a broker-like substring are not flagged');
});

test('the file check walks every directory and allows only the expected files', () => {
  const root = mkdtempSync(join(tmpdir(), 'exp015-files-'));
  try {
    const want = EXPECTED[dir];
    for (const f of want) { mkdirSync(join(root, f, '..'), { recursive: true }); writeFileSync(join(root, f), ''); }
    assert.deepEqual(filesUnder(root), want);
    for (const extra of ['amendment-01/rows.json', 'capture.jsonl', 'amendment-01/deep/fleet.json']) {
      mkdirSync(join(root, extra, '..'), { recursive: true });
      writeFileSync(join(root, extra), '[]');
      assert.notDeepEqual(filesUnder(root), want, `${extra} is found`);
      assert.ok(filesUnder(root).includes(extra), `${extra} is listed`);
      rmSync(join(root, extra));
    }
    // A link named capture, pointing at a directory elsewhere, is found too: a link is never walked past unseen.
    const elsewhere = mkdtempSync(join(tmpdir(), 'exp015-capture-'));
    try {
      writeFileSync(join(elsewhere, 'rows.jsonl'), '{}');
      symlinkSync(elsewhere, join(root, 'capture'), 'dir');
      assert.ok(filesUnder(root).includes('capture'), 'a directory link named capture is listed');
      assert.notDeepEqual(filesUnder(root), want);
      rmSync(join(root, 'capture'));
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the withholding amendment is found by number, needs a date, and cannot sit beside published results', () => {
  const files = { 'data/x/amendment-01.json': { title: 'a' }, 'data/x/amendment-02.json': { results: 'withheld', date: '2026-12-13' } };
  assert.deepEqual(withheldBy(path => files[path], 'x'), { file: 'amendment-02.json', date: '2026-12-13' });
  // A numbering gap stops the build when a later amendment exists: the record page would still list amendment 02.
  assert.throws(() => withheldBy(path => ({ 'data/x/amendment-02.json': files['data/x/amendment-02.json'] })[path], 'x'), /amendment-02\.json breaks the amendment numbering: amendment-01\.json is missing/);
  assert.throws(() => withheldBy(path => ({ ...files, 'data/x/amendment-04.json': { title: 'd' } })[path], 'x'), /amendment-04\.json breaks the amendment numbering: amendment-03\.json is missing/);
  assert.throws(() => withheldBy(path => ({ 'data/x/amendment-00.json': { title: 'z' }, ...files })[path], 'x'), /amendment-00\.json breaks the amendment numbering: amendments are numbered from 01/);
  assert.throws(() => withheldBy(path => ({ 'data/x/amendment-01.json': { results: 'withheld' } })[path], 'x'), /has no date/);
  // A present amendment counts whatever it holds: one holding null, false or 0 is refused, not skipped.
  for (const content of [null, false, 0, '', ['withheld']]) {
    const reader = path => ({ 'data/x/amendment-01.json': content, 'data/x/amendment-02.json': files['data/x/amendment-02.json'] })[path] ?? null;
    reader.exists = path => path === 'data/x/amendment-01.json' || path === 'data/x/amendment-02.json';
    assert.throws(() => withheldBy(reader, 'x'), /amendment-01\.json is not an amendment record/, `amendment 01 holding ${JSON.stringify(content)}`);
  }
  const record = { experiment: { id: 'EXP 999', title: 'Q?' } };
  const read = path => ({ 'data/x/preregistration.json': record, 'data/x/results.json': { n: 1 }, ...files })[path];
  read.quoteProblem = () => null;
  assert.throws(() => experiment(read, 'x'), /withholds the results, but data\/x\/results\.json is published/);
});

test('a published results.json counts whatever it holds: false, 0 or null still sits beside the withholding amendment', () => {
  const record = { experiment: { id: 'EXP 999', title: 'Q?' } };
  const amendment01 = { results: 'withheld', date: '2026-12-13' };
  for (const content of [false, 0, null, '']) {
    const files = { 'data/x/preregistration.json': record, 'data/x/amendment-01.json': amendment01, 'data/x/results.json': content };
    const read = path => (path in files ? files[path] : null);
    read.exists = path => path in files;
    read.quoteProblem = () => null;
    assert.throws(() => experiment(read, 'x'), /withholds the results, but data\/x\/results\.json is published/, `results.json holding ${JSON.stringify(content)}`);
  }
  // The same through the site reader, over real files on disk.
  const root = mkdtempSync(join(tmpdir(), 'exp015-results-'));
  try {
    mkdirSync(join(root, 'data/x'), { recursive: true });
    writeFileSync(join(root, 'data/x/preregistration.json'), JSON.stringify(record));
    writeFileSync(join(root, 'data/x/amendment-01.json'), JSON.stringify(amendment01));
    for (const text of ['false', '0', 'null']) {
      writeFileSync(join(root, 'data/x/results.json'), text);
      const read = siteReader(root);
      read.quoteProblem = () => null;
      assert.equal(read.exists('data/x/results.json'), true);
      assert.throws(() => experiment(read, 'x'), /withholds the results, but data\/x\/results\.json is published/, `results.json holding ${text}`);
      // Without a withholding amendment, a results.json that is not a record is refused rather than read as "no result yet".
      rmSync(join(root, 'data/x/amendment-01.json'));
      const plain = siteReader(root);
      plain.quoteProblem = () => null;
      assert.throws(() => experiment(plain, 'x'), /results\.json is published but holds no result record/, `results.json holding ${text}, no amendment`);
      writeFileSync(join(root, 'data/x/amendment-01.json'), JSON.stringify(amendment01));
    }
    rmSync(join(root, 'data/x/results.json'));
    const none = siteReader(root);
    none.quoteProblem = () => null;
    assert.equal(experiment(none, 'x').results, null, 'no results.json: nothing is published');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the withholding amendment needs a real calendar date, written as a string', () => {
  const withDate = date => path => ({ 'data/x/amendment-01.json': { results: 'withheld', date } })[path];
  for (const date of ['2026-02-31', '2026-13-01', '2026-00-10', '2026-04-31', '2025-02-29', ['2026-12-13'], 20261213, '2026-12-13T00:00:00Z', ' 2026-12-13']) {
    assert.throws(() => withheldBy(withDate(date), 'x'), /has no date \(a real calendar date, YYYY-MM-DD\)/, `date ${JSON.stringify(date)}`);
    assert.equal(isCalendarDate(date), false, `date ${JSON.stringify(date)}`);
  }
  for (const date of ['2026-12-13', '2028-02-29', '2026-01-31']) {
    assert.deepEqual(withheldBy(withDate(date), 'x'), { file: 'amendment-01.json', date });
    assert.equal(isCalendarDate(date), true);
  }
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
  // The updates page lists every entry; the home page only the latest HOME_LATEST, so it carries the amendment only
  // while the amendment is among them (newer updates push it off), and then it must link the amendment itself.
  const onHome = feed.updates.slice(0, HOME_LATEST).includes(entry);
  // Items are matched on their rendered text (tags dropped, character references decoded, whitespace collapsed), not on
  // a literal source spelling, so an item written as `AMENDMENT &#183; EXP 015` is found too (review 9e688edf #22).
  const decode = html => html.replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&middot;/g, '·').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
  const itemsOf = page => [...readFileSync(page, 'utf8').matchAll(/<li class="update-item"[\s\S]*?<\/li>/g)].map(m => m[0])
    .filter(li => /AMENDMENT · EXP 015(?!\d)/.test(decode(li)));
  const hrefOf = li => decode(/<a href="([^"]*)"/.exec(li)?.[1] ?? '').trim();
  if (!onHome) assert.deepEqual(itemsOf('site/index.html'), [], 'the home page shows the amendment only while it is among the latest updates');
  for (const [page, up] of [...(onHome ? [['site/index.html', './']] : []), ['site/updates/index.html', '../']]) {
    const items = itemsOf(page);
    assert.equal(items.length, 1, `${page} shows the amendment exactly once`);
    assert.equal(hrefOf(items[0]), `${up}data/telemetry-truth/amendment-01.json`, `${page} links the amendment`);
  }
});

test('the amendment names the single-broker results it withholds alongside the per-broker comparisons', () => {
  assert.doesNotMatch(amendment.why, /every result it computes is a per-broker comparison/);
  assert.match(amendment.why, /two results about a single broker alone/);
  assert.match(amendment.why, /does not by itself cover the two single-broker results/);
});
