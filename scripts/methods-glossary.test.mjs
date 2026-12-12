// How we test (site/methods/index.html; mission rnd-site-human PR 2, 2026-11-16; the founder found the site "too
// technical / jargon" and "hard to navigate"). The page opens in plain words, then explains the lab's words in a
// glossary (#glossary, one entry per word, ids glossary-<entry>), and folds each method step's dense text under "The
// details" without deleting it. Ported onto the film home (2026-11-26): the home no longer links lab words; every
// glossary link in the built site must still land on an entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { builtCopy } from './test-build.mjs';
import { stripBlocks, stripTags } from './test-html-text.mjs';
import { bannedIn, jargonIn, readable } from './plain-words.mjs';

const PAGE = 'site/methods/index.html';
const html = readFileSync(PAGE, 'utf8');

/** The glossary entries in page order: { id, term, definition (HTML of its first paragraph), body }.
 *  Input contract: the methods page as the repo authors it; a commented-out entry still counts and is out of scope. */
export function glossaryEntries(page) {
  const list = page.match(/<dl class="glossary-list">([\s\S]*?)<\/dl>/)?.[1] ?? '';
  return [...list.matchAll(/<div id="glossary-([a-z0-9-]+)"><dt>([\s\S]*?)<\/dt><dd>([\s\S]*?)<\/dd><\/div>/g)]
    .map(([, id, term, body]) => ({ id, term: stripTags(term).trim(), definition: body.match(/^<p>([\s\S]*?)<\/p>/)?.[1] ?? '', body }));
}

/** The opening a visitor reads first: the hero and "How we test, in plain words", without the folded details. */
export function opening(page) {
  const hero = page.match(/<section class="company-hero[\s\S]*?<\/section>/)?.[0] ?? '';
  const plain = page.match(/<section\b[^>]*\sid="in-plain-words"[\s\S]*?<\/section>/)?.[0] ?? '';
  return stripBlocks(hero + plain, ['details']);
}

const sentences = text => text.trim().split(/(?<=[.!?])\s+(?=[A-Z“"])/).filter(Boolean);

test('the glossary: at least the plan\'s terms, each a plain definition of one or two sentences, ids unique', () => {
  const entries = glossaryEntries(html);
  assert.ok(entries.length >= 25, `the glossary explains the plan's terms (found ${entries.length})`);
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], 'no id is used twice on the page');
  // PLAN B2's surface words, each explained by an entry (by its anchor).
  for (const id of ['station', 'pre-registered', 'counted-run', 'arm', 'seat', 'value-frontier', 'gate', 'refuted', 'fixture', 'harness',
    'broker', 'blind-run', 'source-card', 'record-hash', 'frozen-analysis', 'census', 'strict-ack', 'jev', 'laya', 'nina', 'linter',
    'green-red', 'same', 'kv-cache', 'latent-handoff', 'silent-inert', 'system-1', 'machine-names']) {
    assert.ok(entries.some(e => e.id === id), `#glossary-${id} is in the glossary`);
  }
  for (const e of entries) {
    const words = readable(e.definition).trim();
    assert.ok(words.length >= 20, `${e.term}: a definition in words`);
    assert.ok(sentences(words).length <= 2, `${e.term}: one or two sentences, found ${sentences(words).length}: ${words}`);
    const example = e.body.match(/<p class="glossary-example">([\s\S]*?)<\/p>/)?.[1];
    if (example) assert.match(example, /^<strong>Example:<\/strong> /, `${e.term}: an example is labelled as one`);
  }
  // The hash disclaimer is said once more, site-wide, in the glossary: a hash identifies bytes, not truth.
  assert.match(entries.find(e => e.id === 'record-hash').definition, /does not show that the experiment was right or that a claim is true|not that the experiment was right/);
});

test('four glossary definitions carry their corrected wording: pre-registered, blind run (diff-blind), uncertainty range, record', () => {
  // Each old wording contradicted another part of the site. These assert the
  // words only; they do not check every page for other uses of the terms.
  const entry = id => glossaryEntries(html).find(e => e.id === id);
  const def = id => readable(entry(id).definition);
  // A few trial calls before the plan is written are allowed (the Counted run entry), so the plan precedes the counted runs.
  assert.doesNotMatch(def('pre-registered'), /before running anything/);
  assert.match(def('pre-registered'), /before the runs that count/);
  // "Blind" on the red-build pages means judging with information withheld; this entry is the EXP 005 failure, diff-blind.
  assert.equal(entry('blind-run').term, 'Blind run (diff-blind)');
  assert.match(def('blind-run'), /It is not blinded judging, where a reviewer is kept from some information on purpose\./);
  const label = html.match(/<nav class="glossary-index"[\s\S]*?<\/nav>/)[0].match(/href="#glossary-blind-run">([^<]*)</)?.[1];
  assert.equal(label, 'Blind run (diff-blind)', 'the index shows the same term');
  // Overlapping ranges do not by themselves settle a difference (the interval of the difference can exclude zero).
  assert.doesNotMatch(def('uncertainty-range'), /neither is clearly ahead/);
  assert.match(def('uncertainty-range'), /Two ranges overlapping does not by itself settle whether two results differ; a study’s own comparison rule does\./);
  // Scoped to the mechanism: only a number that is itself a link to a record is read from it at build time;
  // hand-written figures beside a record link (the Lab 06 timeline's "four models on the same 60 cases") are not.
  assert.doesNotMatch(def('record'), /Numbers on our pages are read from it/);
  assert.doesNotMatch(def('record'), /A number on a page that links to a record is read from it/);
  assert.match(def('record'), /A number that is itself a link to a record is read from that record when the site is built; a number written in a sentence beside a link to a record is not\./);
});

test('every glossary anchor exists and is linked: the index lists each entry once, and every glossary link on the methods page and the home page lands on one', () => {
  const ids = new Set(glossaryEntries(html).map(e => e.id));
  const index = html.match(/<nav class="glossary-index"[\s\S]*?<\/nav>/)?.[0] ?? '';
  const listed = [...index.matchAll(/href="#glossary-([a-z0-9-]+)"/g)].map(m => m[1]);
  assert.deepEqual([...listed].sort(), [...ids].sort(), 'the index links every entry, and only entries');
  assert.equal(new Set(listed).size, listed.length, 'each entry once in the index');
  // The glossary links in two sources only: the methods page itself and the home (the as-built test below covers the rest).
  const home = readFileSync('site/index.html', 'utf8');
  const links = [...html.matchAll(/href="#glossary-([a-z0-9-]+)"/g), ...home.matchAll(/href="methods\/#glossary-([a-z0-9-]+)"/g)].map(m => m[1]);
  assert.deepEqual(links.filter(id => !ids.has(id)), [], 'glossary links on the methods page or the home page with no entry');
});

test('the page opens in plain words: none of the banned lab words, short sentences, and the five things it must say', () => {
  const first = opening(html);
  assert.ok(first.includes('id="in-plain-words"'), 'the plain opening is on the page');
  const text = readable(first);
  assert.deepEqual(bannedIn(text), [], 'say it plainly (PLAN B3), or move the term into the glossary or the details');
  assert.deepEqual(jargonIn(text), [], 'none of the home page\'s listed lab words either');
  for (const s of sentences(readable(first.match(/<div class="company-prose method-opening">[\s\S]*$/)[0]))) {
    assert.ok(s.split(/\s+/).length <= 25, `at most about 25 words a sentence (PLAN B1): ${s}`);
  }
  // What we test, planned in writing, what a limit means, results that did not hold up, why some are exploratory.
  const heads = [...first.matchAll(/<h3>([^<]*)<\/h3>/g)].map(m => m[1]);
  assert.deepEqual(heads, ['What we test.', 'Planned in writing before it runs.', 'What a limit means.', 'When a result does not hold up.', 'Why some results are exploratory.']);
  for (const entry of ['pre-registered', 'limit', 'refuted', 'exploratory']) assert.ok(first.includes(`href="#glossary-${entry}"`), `the opening links ${entry}`);
  assert.match(text, /stays published/, 'a result that did not hold up stays published');
  assert.match(text, /not a check by an outside team/, 'a rerun by our own team is not outside replication');
});

test('the earlier opening and the dated corrections are on the page, and each listed step has a plain first line and a "The details" fold', () => {
  assert.ok(html.includes('<p>A public number should have an inspectable method, date and source boundary.'), 'the earlier opening is on the page');
  for (const date of ['2026-11-01', '2026-11-02']) assert.ok(html.includes(`<time datetime="${date}">`), `the ${date} source date`);
  for (const id of ['pre-registration', 'freezing', 'spend', 'refutation', 'review', 'reproduce', 'limits']) {
    const section = html.match(new RegExp(`<section\\b[^>]*\\sid="${id}"[\\s\\S]*?</section>`))?.[0] ?? '';
    assert.match(section, /<p class="method-plain">In short: /, `${id}: a plain first line`);
    assert.ok(section.indexOf('<p class="method-plain">In short: ') < section.indexOf('<details class="method-details">'), `${id}: the plain line comes before the fold`);
    assert.match(section, /<details class="method-details"><summary>The details[^<]* <span aria-hidden="true">\+<\/span><\/summary>/, `${id}: its detail folded under "The details"`);
    if (id === 'review' || id === 'limits') {
      assert.equal(section.split('<time datetime="2026-11-02">').length - 1, 1, `${id}: its dated 2 November correction`);
    }
  }
  // A dated correction is named, with its date, in the summary a reader sees closed.
  assert.match(html, /<summary>The details, and a wording correction of 2 November 2026 /);
  // The site-wide standard every page's boundary note links stays open.
  const standard = html.match(/<section\b[^>]*\sid="publication-standard"[\s\S]*?<\/section>/)[0];
  const clarification = standard.match(/<details id="homepage-wording" open>[\s\S]*?<\/details>/)?.[0];
  assert.ok(clarification, 'the homepage wording clarification stays open in the publication standard');
  assert.match(clarification, /<summary>Wording clarification · <time datetime="2026-11-01">/);
  assert.match(clarification, /<time datetime="2026-11-02">2 November 2026<\/time>: the earlier Evidence links/);
  assert.ok(!standard.replace(clarification, '').includes('<details'), 'the rest of the publication standard stays unfolded');
  assert.ok(standard.includes('A hash identifies bytes; it does not validate the experiment or establish that a claim is true.'));
});

test('as built: every glossary link in the site resolves to an entry on the methods page', { timeout: 600_000 }, () => {
  const dist = join(builtCopy(), 'dist');
  const methods = readFileSync(join(dist, 'methods', 'index.html'), 'utf8');
  const ids = new Set(glossaryEntries(methods).map(e => e.id));
  assert.ok(ids.size >= 25, 'the built page carries the glossary');
  // Every link to a glossary entry anywhere in the built site lands on one.
  const broken = [];
  const walk = dir => readdirSync(dir).flatMap(name => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));
  for (const file of walk(dist).filter(f => f.endsWith('.html'))) {
    const rel = posix.normalize(file.slice(dist.length + 1).replaceAll('\\', '/'));
    for (const m of readFileSync(file, 'utf8').matchAll(/\shref="([^"#]*)#glossary-([^"]+)"/g)) {
      const target = posix.normalize(posix.join(posix.dirname(rel), m[1] || posix.basename(rel)));
      if (!/^methods\/(?:index\.html)?$/.test(target) || !ids.has(m[2])) broken.push(`${rel}: ${m[0].trim()}`);
    }
  }
  assert.deepEqual(broken, [], 'glossary links that do not land on an entry');
});
