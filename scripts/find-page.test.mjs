import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  filter, paramsFromSearch, searchFromParams, cleanParams, isEmpty, normalize, numberLabel, safeHref, facetValues, monthLabel, KEYS, topicLabels, resultPage, groupResults, detailEntries, RESULT_PAGE_SIZE,
} from '../site/assets/find.mjs';
import { hrefOnSite } from './site-index.mjs';

const moduleUrl = new URL('../site/assets/find.mjs', import.meta.url);
const html = readFileSync(new URL('../site/find/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../site/assets/find.css', import.meta.url), 'utf8');
const source = readFileSync(moduleUrl, 'utf8');

const items = [
  { type: 'experiment', id: 'exp-005', title: 'Does a gate catch drift?', date: '2026-09-14', stage: 'results', outcome: 'refuted', topics: ['blueprints', 'ci'], summary: 'The claim did not hold.', href: 'journal/jev-gate.html' },
  { type: 'experiment', id: 'exp-012', title: 'Self verification', date: '2026-10-02', stage: 'pre-registered', topics: ['verification'], summary: 'Can a model check itself?', href: 'experiments/self-verify/' },
  { type: 'note', id: 'note-cafe', title: 'Notes from the Café', date: '2026-10-20', stage: 'published', topics: ['factory'], summary: 'A résumé of the week.', href: 'journal/cafe.html' },
  { type: 'lab', id: 'lab-06', title: 'Lab 06', date: '2026-10-29', stage: 'results', outcome: 'mixed', topics: ['ci', 'factory'], summary: 'Runs on org machines.', href: 'labs/06/' },
  { type: 'tool', id: 'bce', title: 'Blueprint conformance engine', date: '2026-09-23', stage: 'released', outcome: 'supported', topics: ['blueprints'], summary: 'Checks code against a blueprint.', href: 'projects/bce/' },
];
const ids = list => list.map(item => item.id);

test('empty parameters return every item in input order', () => {
  assert.deepEqual(ids(filter(items, {})), ids(items));
  assert.deepEqual(ids(filter(items, paramsFromSearch(''))), ids(items));
  assert.deepEqual(ids(filter(items, { q: '   ' })), ids(items));
  assert.ok(isEmpty({}));
});

test('within one facet values are OR-ed', () => {
  assert.deepEqual(ids(filter(items, { type: ['note', 'tool'] })), ['note-cafe', 'bce']);
  assert.deepEqual(ids(filter(items, { topic: ['verification', 'factory'] })), ['exp-012', 'note-cafe', 'lab-06']);
  assert.deepEqual(ids(filter(items, { outcome: ['refuted', 'mixed'] })), ['exp-005', 'lab-06']);
});

test('across facets every condition must hold (AND)', () => {
  assert.deepEqual(ids(filter(items, { type: ['experiment', 'lab'], topic: ['ci'] })), ['exp-005', 'lab-06']);
  assert.deepEqual(ids(filter(items, { type: ['experiment', 'lab'], topic: ['ci'], stage: ['results'], outcome: ['mixed'] })), ['lab-06']);
  assert.deepEqual(ids(filter(items, { type: ['experiment'], date: '2026-10' })), ['exp-012']);
  assert.deepEqual(ids(filter(items, { type: ['tool'], outcome: ['refuted'] })), []);
});

test('an item without an outcome never matches an outcome filter', () => {
  assert.ok(!ids(filter(items, { outcome: ['supported', 'refuted', 'mixed'] })).includes('exp-012'));
});

test('text search covers title, summary and topics, ignoring case and accents', () => {
  assert.deepEqual(ids(filter(items, { q: 'GATE' })), ['exp-005']);
  assert.deepEqual(ids(filter(items, { q: 'cafe' })), ['note-cafe']);
  assert.deepEqual(ids(filter(items, { q: 'Résumé' })), ['note-cafe']);
  assert.deepEqual(ids(filter(items, { q: 'resume' })), ['note-cafe']);
  assert.deepEqual(ids(filter(items, { q: 'org machines' })), ['lab-06']);
  assert.deepEqual(ids(filter(items, { q: 'verification' })), ['exp-012']);
  assert.deepEqual(ids(filter(items, { q: 'blueprints' })), ['exp-005', 'bce']);
  assert.deepEqual(ids(filter(items, { q: 'self check' })), ['exp-012'], 'every word must match, in any field');
  assert.deepEqual(ids(filter(items, { q: 'drift zebra' })), []);
  assert.deepEqual(ids(filter(items, { q: 'note-cafe' })), [], 'arbitrary ids are not searched');
  assert.deepEqual(ids(filter(items, { q: 'jev-gate.html' })), [], 'hrefs are not searched');
  assert.equal(normalize('  Ångström  Café '), 'angstrom cafe');
});

test('text search combines with facets', () => {
  assert.deepEqual(ids(filter(items, { q: 'blueprint', type: ['tool'] })), ['bce']);
});

test('number labels from experiment and lab ids are searchable and visible in result metadata', () => {
  const numbered = [
    { ...items[0], id: 'exp-007', title: 'A neutral title', summary: 'A neutral summary.', topics: [] },
    { ...items[3], id: 'lab-05', title: 'Another neutral title', summary: 'Another summary.', topics: [] },
  ];
  assert.equal(numberLabel(numbered[0]), 'EXP 007');
  assert.equal(numberLabel(numbered[1]), 'Lab 05');
  assert.equal(numberLabel(items[2]), '');
  assert.deepEqual(ids(filter(numbered, { q: 'exp 7' })), ['exp-007']);
  assert.deepEqual(ids(filter(numbered, { q: 'exp 007' })), ['exp-007']);
  assert.deepEqual(ids(filter(numbered, { q: 'lab 05' })), ['lab-05']);
  const amendment = { type: 'update', id: 'update-exp-020-amendment-04', title: 'Same title', summary: 's', topics: [] };
  assert.equal(numberLabel(amendment), 'EXP 020 · Amendment 04', 'numbered updates are told apart by a label, not a changed title');
  assert.equal(numberLabel({ type: 'update', id: 'update-exp-005-erratum-01' }), 'EXP 005 · Erratum 01');
  assert.equal(numberLabel({ type: 'update', id: 'update-exp-005-results' }), '');
  assert.deepEqual(ids(filter([amendment], { q: 'amendment 04' })), ['update-exp-020-amendment-04']);
  assert.match(source, /if \(label\) meta\.append\(element\(doc, 'span', \{\}, label\)\)/, 'the same label is rendered in the visible meta line');
});

test('numbered references match alternate spellings and retain related records', () => {
  const experiment = items[0];
  const lab = items[3];
  const amendment = { ...experiment, id: 'update-exp-005-amendment-02', type: 'update', stage: 'amendment' };
  const note = { ...items[2], summary: 'This note cites EXP 005 and Lab 06.' };
  const longer = { ...items[2], id: 'note-longer', summary: 'Compare EXP 050 and Lab 16.' };
  const unrelated = { ...items[2], id: 'note-unrelated', title: 'From the lab', summary: '6 new runs.' };
  const catalog = [experiment, lab, amendment, note, longer, unrelated];
  for (const q of ['EXP 005', 'EXP-005', 'exp5', 'exp‑5', '_EXP-005_', '__exp5__']) {
    assert.deepEqual(ids(filter(catalog, { q })), ['exp-005', 'update-exp-005-amendment-02', 'note-cafe'], q);
  }
  for (const q of ['Lab 06', 'Lab 6', 'Lab-06', 'lab06', '(Lab 06)', 'Lab 06.', '_Lab 06_']) {
    assert.deepEqual(ids(filter(catalog, { q })), ['lab-06', 'note-cafe'], q);
  }
  assert.deepEqual(ids(filter(catalog, { q: 'EXP‑005 amendment 02', type: ['update'] })), ['update-exp-005-amendment-02']);
  assert.deepEqual(ids(filter(catalog, { q: 'exp5 lab6' })), ['note-cafe']);
  assert.deepEqual(ids(filter(catalog, { q: 'lab06', topic: ['ci'] })), ['lab-06']);
});

test('a numbered reference in one topic still matches, but words from different fields never form one', () => {
  const topical = { ...items[2], id: 'note-topic', title: 'Runner notes', summary: 'Machines.', topics: ['lab-6'] };
  const split = { ...items[2], id: 'note-split', title: 'Runner notes', summary: 'Machines.', topics: ['lab', '6'] };
  const across = { ...items[2], id: 'note-across', title: 'From the lab', summary: 'Machines.', topics: ['6'] };
  const catalog = [topical, split, across];
  for (const q of ['lab-6', 'lab 6', 'Lab 06']) {
    assert.deepEqual(ids(filter(catalog, { q })), ['note-topic'], q);
  }
  assert.deepEqual(ids(filter(catalog, { q: 'lab-6 runner' })), ['note-topic']);
  assert.deepEqual(ids(filter(catalog, { q: 'lab 7' })), []);
});

test('experiment number searches include dated updates and shared recordings', () => {
  const results = { type: 'update', id: 'update-exp-005-results', title: 'The result', summary: 'A new measurement.' };
  const plan = { ...results, id: 'update-exp-005-preregistration', title: 'The plan' };
  const recording = { ...results, id: 'update-exp-001-003-recorded', title: 'Three recorded recipes' };
  const catalog = [results, plan, recording];
  assert.deepEqual(ids(filter(catalog, { q: '(EXP-005)', type: ['update'] })), [results.id, plan.id]);
  for (const q of ['EXP 001', 'exp2', 'EXP-003']) {
    assert.deepEqual(ids(filter(catalog, { q })), [recording.id], q);
  }
  assert.deepEqual(filter(catalog, { q: 'exp-004' }), []);
  assert.equal(numberLabel(results), '', 'extra references are for search');
});

test('the stage options omit Kind duplicates while saved stage links still filter', () => {
  const sameAsKind = [
    { ...items[2], stage: 'note' },
    { ...items[4], stage: 'tool' },
  ];
  assert.deepEqual(facetValues([...items, ...sameAsKind], 'stage'), ['pre-registered', 'published', 'released', 'results']);
  assert.deepEqual(ids(filter(sameAsKind, paramsFromSearch('?stage=note'))), ['note-cafe']);
  assert.deepEqual(ids(filter(sameAsKind, paramsFromSearch('?stage=tool'))), ['bce']);
});

test('group matching entries by exact destination and keep every matching amendment', () => {
  const note = items[2];
  const amendment = { ...note, id: 'change', type: 'update', stage: 'amendment' };
  const anchor = { ...note, href: note.href + '#follow-up' };
  const invalid = { ...note, href: '/off-site' };
  const source = [amendment, anchor, note, invalid, invalid];
  assert.deepEqual(groupResults(filter(source, {})), [[amendment, note], [anchor]]);
  assert.deepEqual(groupResults(filter(source, { stage: ['amendment'] })), [[amendment]]);
  assert.deepEqual(groupResults(filter(source, { q: 'absent' })), []);
});

test('a full multi-word title ranks ahead of mentions while groups keep their history', () => {
  const mention = { ...items[2], title: 'What we learned', summary: 'We tested the agent space.' };
  const hiddenTitle = { ...mention, id: 'update-mention', type: 'update', title: 'The agent space' };
  const exact = { ...items[3], title: 'The Agént Space?!' };
  const exactUpdate = { ...exact, id: 'update-space', type: 'update', title: 'An update from the agent space' };
  const secondExact = { ...exact, id: 'lab-08', href: 'labs/08/' };
  const secondMention = { ...mention, id: 'note-later', href: 'journal/other.html' };
  const records = [hiddenTitle, mention, secondMention, exactUpdate, exact, secondExact];
  const q = '  THE AGENT SPACE  ';
  const groups = groupResults(filter(records, { q }), q);
  assert.deepEqual(groups, [[exactUpdate, exact], [secondExact], [hiddenTitle, mention], [secondMention]]);
  assert.deepEqual(resultPage(groups, 1).visible, [[exactUpdate, exact]]);

  const titleWithoutPunctuation = { ...exact, title: 'The agent space' };
  const punctuatedQuery = 'the agent space?';
  assert.deepEqual(groupResults(filter([mention, titleWithoutPunctuation], { q: punctuatedQuery }), punctuatedQuery),
    [[titleWithoutPunctuation]]);
});

test('a single-word topic search keeps the incoming order', () => {
  const note = { ...items[2], summary: 'A report about failover.' };
  const lab = { ...items[3], title: 'Failover' };
  assert.deepEqual(groupResults(filter([note, lab], { q: 'failover' }), 'failover'), [[note], [lab]]);
});

test('details show exact text once and retain each matching entry', () => {
  const tool = Object.freeze({ ...items[4], date: '2026-12-09', summary: 'A tool description and its limit.' });
  const update = Object.freeze({ ...tool, id: 'update-tool', type: 'update', stage: 'tool' });
  const later = { ...update, id: 'update-later', date: '2026-12-12' };
  const retitled = { ...update, id: 'update-retitled', title: 'A distinct title' };
  const corrected = { ...update, id: 'update-corrected', summary: 'A revised description.' };
  const group = [tool, update, later, retitled, corrected];
  const [matchingUpdates] = groupResults(filter(group, { q: 'a tool description', type: ['update'], date: '2026-12' }));
  assert.deepEqual(detailEntries(group), [tool, { ...update, summary: '' }, later, retitled, corrected]);
  assert.deepEqual(detailEntries(matchingUpdates), [update, later, retitled]);
});

test('an entry whose destination fails safeHref is left out of the results and never rendered as a link', () => {
  const note = items[2];
  const offSite = [{ ...note, id: 'a', href: '/off-site' }, { ...note, id: 'b', href: 'https://example.invalid/x' }, { ...note, id: 'c', href: '../up/' },
    { ...note, id: 'd', href: '' }, { ...note, id: 'e', href: undefined }, { ...note, id: 'f', href: '#only-anchor' }];
  for (const entry of offSite) assert.equal(safeHref(entry.href), null, String(entry.href));
  // An unsafe entry is excluded: it never becomes a result, never joins a real destination and never counts as a page.
  assert.deepEqual(groupResults([...offSite, note]), [[note]]);
  assert.deepEqual(groupResults([offSite[0], note, offSite[1], note]), [[note, note]]);
  assert.deepEqual(groupResults(offSite), []);
  assert.equal(resultPage(groupResults([...offSite, note])).remaining, 0);
  // The count line and the empty state are derived from the grouped entries, so excluded entries are not counted.
  assert.match(source, /const groups = groupResults\(filter\(items, current\), current\.q\);\s*const shown = groups\.reduce\(\(total, group\) => total \+ group\.length, 0\);/, 'render counts only shown entries');
  assert.doesNotMatch(source.slice(source.indexOf('function render('), source.indexOf('function metadata(')), /found\.length/, 'render never counts unfiltered matches');
  // The row renders an unsafe destination as plain heading text, never as a link (site/assets/find.mjs row()).
  assert.match(source, /const href = safeHref\(item\.href\);\s*if \(href\) heading\.append\(element\(doc, 'a'[^\n]*\n\s*else heading\.textContent = String\(item\.title \?\? ''\);/, 'an unsafe destination renders unlinked');
});

test('pagination counts destination pages, not entries, and retains entries beyond the first page', () => {
  const records = Array.from({ length: RESULT_PAGE_SIZE + 6 }, (_, index) =>
    ({ ...items[2], href: `journal/note-${index}.html` }));
  const extra = { ...records.at(-1), id: 'amendment', stage: 'amendment' };
  const groups = groupResults([...records, extra]);
  const { visible, remaining } = resultPage(groups);
  assert.equal(visible.length, RESULT_PAGE_SIZE);
  assert.equal(remaining, 6);
  assert.deepEqual(groups.slice(visible.length).at(-1), [records.at(-1), extra]);
  // Two entries that share a destination collapse into one page: the count and the reveal shrink by one, no entry lost.
  const shared = records.map((record, index) => (index === 1 ? { ...record, href: records[0].href } : record));
  const collapsed = groupResults(shared);
  assert.equal(collapsed.length, shared.length - 1);
  assert.deepEqual(collapsed[0], [shared[0], shared[1]]);
  assert.equal(resultPage(collapsed).remaining, 5);
  assert.equal(collapsed.flat().length, shared.length, 'every entry is still in a group');
});

test('unknown parameters and malformed values are ignored', () => {
  assert.deepEqual(ids(filter(items, { foo: 'bar', sort: 'x' })), ids(items));
  assert.deepEqual(ids(filter(items, paramsFromSearch('?utm_source=x&page=2'))), ids(items));
  assert.deepEqual(cleanParams({ date: '2026-13', q: 7, extra: 1 }), { q: '7', type: [], stage: [], outcome: [], topic: [], date: '' });
  assert.deepEqual(paramsFromSearch('?date=October'), cleanParams({}));
  assert.deepEqual(filter(null, {}), []);
  assert.deepEqual(filter([null, 3, 'x'], {}), []);
});

test('URL state round-trips with a fixed key order', () => {
  const params = { q: 'gate drift', type: ['experiment', 'lab'], stage: ['results'], outcome: ['refuted'], topic: ['ci', 'factory'], date: '2026-10' };
  const search = searchFromParams(params);
  assert.equal(search, '?q=gate+drift&type=experiment&type=lab&stage=results&outcome=refuted&topic=ci&topic=factory&date=2026-10');
  assert.deepEqual(paramsFromSearch(search), cleanParams(params));
  assert.equal(searchFromParams(paramsFromSearch(search)), search);
  assert.deepEqual([...new URLSearchParams(search).keys()].filter((k, i, a) => a.indexOf(k) === i), KEYS);
});

test('URL parsing tolerates order, commas, duplicates and an empty query', () => {
  assert.equal(searchFromParams({}), '');
  assert.equal(searchFromParams(paramsFromSearch('')), '');
  assert.deepEqual(paramsFromSearch('date=2026-09&topic=ci,factory&topic=ci&q=&type=note'),
    { q: '', type: ['note'], stage: [], outcome: [], topic: ['ci', 'factory'], date: '2026-09' });
  assert.deepEqual(paramsFromSearch('?q=caf%C3%A9'), { ...cleanParams({}), q: 'café' });
  assert.equal(searchFromParams(paramsFromSearch('?q=caf%C3%A9')), '?q=caf%C3%A9');
});

test('helpers: safe links, facet values, month labels', () => {
  assert.equal(safeHref('journal/a.html'), 'journal/a.html');
  assert.equal(safeHref('/labs/06/'), null, 'a leading slash is refused, not repaired');
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('https://example.com/'), null);
  assert.equal(safeHref('//example.com/'), null);
  assert.deepEqual(facetValues(items, 'topics'), ['blueprints', 'ci', 'factory', 'verification']);
  assert.deepEqual(facetValues(items, 'stage'), ['pre-registered', 'published', 'released', 'results']);
  assert.equal(monthLabel('2026-10'), 'October 2026');
});

test('safeHref on the page agrees with the site index\'s on-site gate (hrefOnSite) for every shape of link', () => {
  const pages = new Set(['index.html', 'experiments/index.html', 'journal/a.html', 'labs/x/index.html', 'projects/t/index.html']);
  const good = ['index.html#all-experiments', 'experiments/#bench', 'experiments/', 'journal/a.html', 'labs/x/index.html', 'projects/t/'];
  const bad = ['../journal/a.html', 'journal/../journal/a.html', './journal/a.html', 'journal/./a.html', '..', '/journal/a.html', '//example.com/x',
    '\\\\host\\x', 'https://example.com/', 'javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,x', '#top', '', 'journal/a b.html', 'journal/"a".html', ' journal/a.html'];
  for (const href of good) { assert.equal(safeHref(href), href, href); assert.ok(hrefOnSite(href, pages), `index: ${href}`); }
  for (const href of bad) { assert.equal(safeHref(href), null, JSON.stringify(href)); assert.ok(!hrefOnSite(href, pages), `index: ${JSON.stringify(href)}`); }
});

test('the template has one site header, a canonical link and one list marker', () => {
  assert.equal(html.match(/<header\b[^>]*class="site-header\b/g)?.length, 1);
  assert.equal(html.match(/<header\b/g)?.length, 1);
  assert.match(html, /<link rel="canonical" href="https:\/\/odin-labs-ai\.github\.io\/odin-rnd\/find\/">/);
  assert.equal(html.split('<!--FIND_LIST-->').length - 1, 1);
  assert.equal(html.match(/<h1\b/g)?.length, 1);
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(ids.length, new Set(ids).size, 'duplicate id');
});

test('the template carries the search UI the module expects', () => {
  for (const id of ['find-form', 'find-search', 'find-filters', 'find-stage-options', 'find-topic-options', 'find-date', 'find-count', 'find-clear', 'find-results', 'find-static']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /<input id="find-search" name="q" type="search"/);
  // The search box has a visible label and a visible hint: the label names it (not visually hidden), the hint explains
  // the "/" shortcut and is tied to the box by aria-describedby; aria-keyshortcuts stays for assistive technology.
  const label = /(<label\b[^>]*\sfor="find-search"[^>]*>)([^<]+)<\/label>/.exec(html);
  assert.ok(label, 'a label for the search box');
  assert.doesNotMatch(label[1], /visually-hidden|\shidden\b|aria-hidden/, 'the label is visible (whole start tag checked)');
  assert.equal(label[2].trim(), 'Search the library', 'the accessible name holds');
  const input = /<input id="find-search"[^>]*>/.exec(html)[0];
  assert.match(input, /\saria-keyshortcuts="\/"/);
  const described = /\saria-describedby="([^"]+)"/.exec(input)?.[1];
  assert.ok(described, 'the box is described by its hint');
  const hint = new RegExp(`<(p|span)\\b[^>]*\\bid="${described}"[^>]*>([\\s\\S]*?)</\\1>`).exec(html);
  assert.ok(hint, 'aria-describedby resolves to an element on the page');
  assert.doesNotMatch(hint[0], /aria-hidden|hidden\b|visually-hidden/, 'the hint is visible');
  assert.match(hint[2], /Press <kbd>\/<\/kbd>/, 'the hint names the shortcut key');
  assert.match(html, /id="find-count"[^>]*aria-live="polite"/);
  for (const name of ['type', 'outcome']) assert.match(html, new RegExp(`<fieldset[\\s\\S]*name="${name}"`));
  assert.equal(html.match(/<fieldset\b/g)?.length, 4);
  assert.match(html, /<form id="find-form"[^>]*\shidden>/, 'the form stays hidden until the index loads');
  const fallback = html.match(/<div id="find-static"[\s\S]*?<\/div>/)[0];
  assert.doesNotMatch(fallback, /\shidden/, 'the static list is visible without JavaScript');
  assert.match(fallback, /All library entries are shown.*Find on Page/, 'the unfiltered list explains how to search when enhancement is unavailable');
});

test('the template loads nothing from elsewhere and holds no numbers or index link', () => {
  for (const [, src] of html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)) assert.doesNotMatch(src, /^(https?:)?\/\//, src);
  assert.equal(html.match(/<script\b/g)?.length, 1);
  assert.match(html, /<script type="module" src="\.\.\/assets\/find\.mjs"><\/script>/);
  for (const [, href] of html.matchAll(/<link\b[^>]*\bhref="([^"]+)"/g)) {
    if (!href.startsWith('https://odin-labs-ai.github.io/odin-rnd/')) assert.doesNotMatch(href, /^(https?:)?\/\//, href);
  }
  assert.doesNotMatch(html, /index\.json/);
  const main = html.match(/<main[\s\S]*<\/main>/)[0].replace(/<[^>]+>/g, ' ');
  assert.doesNotMatch(main, /\d/, 'no counts or numbers in the page text');
});

test('the module has no imports and fetches only the site index', () => {
  assert.doesNotMatch(source, /^\s*import\b/m);
  assert.doesNotMatch(source, /\bimport\s*\(/);
  assert.doesNotMatch(source, /https?:\/\//);
  assert.deepEqual([...source.matchAll(/\bfetch\((.*?), \{/g)].map(m => m[1].trim()), ["new URL('../data/index.json', doc.baseURI)"]);
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|document\.write|eval\(/);
});

test('the stylesheet uses existing tokens, keeps tap targets and has no motion', () => {
  assert.match(css, /var\(--rule\)/);
  assert.match(css, /var\(--brand\)/);
  assert.doesNotMatch(css, /@keyframes|transition:\s*(?!none)[a-z]|animation:\s*(?!none)[a-z]/);
  for (const selector of ['.find-check', '.find-clear', '.find-chip', '.find-more']) {
    assert.match(css, new RegExp(`\\${selector}\\{[^}]*min-height:4[4-9]px`), selector);
  }
});

test('coarse pointers hide the keyboard slash hint', () => {
  assert.match(css, /@media\s*\(pointer:coarse\)\s*\{\s*\.find-hint\s*\{\s*display:none\s*\}\s*\}/);
});

test('importing the module without a find page does nothing and does not throw', () => {
  // The stub matches the sitewide activity loader: a document with only addEventListener/getElementById.
  const script = `
    globalThis.document = { addEventListener() { throw new Error('listener'); }, getElementById() { return null; } };
    globalThis.window = { location: { pathname: '/odin-rnd/find/' }, fetch() { throw new Error('fetched'); } };
    globalThis.fetch = () => { throw new Error('fetched'); };
    await import(process.argv[1]);
    console.log('ok');`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script, fileURLToPath(moduleUrl)], { encoding: 'utf8' });
  assert.equal(out.trim(), 'ok');
});

test('topic labels come from the index\'s label map, and a bare array or a missing map gives none', () => {
  assert.deepEqual(topicLabels({ items: [], topics: { ci: 'CI', gates: ' Gates ', bad: 3 } }), { ci: 'CI', gates: 'Gates' });
  assert.deepEqual(topicLabels([]), {});
  assert.deepEqual(topicLabels({ items: [] }), {});
  assert.deepEqual(topicLabels(null), {});
});
