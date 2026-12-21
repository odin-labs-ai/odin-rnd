import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { PREREG_KIND } from './updates.mjs';
import { decodeCharRefs, textOf, tokenize } from './html-text.mjs';

// The methods page (site/methods/index.html) explains how the lab works by citing files in this repository. A cite
// that no longer exists is a claim the page can no longer back, so every repository path it names must exist, and
// the page must stay reachable (sitemap, home page link). vp-grow-odin-r-d bundle-1 WO-04.
const PAGE = 'site/methods/index.html';
const html = readFileSync(PAGE, 'utf8');

/** Every <code>…</code> that names a repository path: a top-level folder or file of this repository. */
export function citedPaths(source) {
  const roots = /^(experiments|scripts|docs|site|research|results|runs|harness|demos|\.github)\/|^(AGENTS|README|PRODUCT|DESIGN)\.md$|^package\.json$/;
  return [...source.matchAll(/<code>([^<\s]+)<\/code>/g)].map(m => m[1]).filter(p => roots.test(p));
}

test('every repository path the methods page cites exists in the tree', () => {
  const cited = citedPaths(html);
  assert.ok(cited.length >= 15, `the page cites its claims (found ${cited.length})`);
  const missing = cited.filter(p => !existsSync(p));
  assert.deepEqual(missing, [], 'dead cites on the methods page');
});

test('every <code> cite that looks like a path is either checked or a known site-relative alias', () => {
  // A cite with a slash that is NOT under a checked root would escape the dead-cite check: refuse it, except the one
  // site-relative alias the page explains (data/ is site/data/ as served).
  const slashy = [...html.matchAll(/<code>([^<\s]+\/[^<\s]*)<\/code>/g)].map(m => m[1]);
  const unchecked = slashy.filter(p => !citedPaths(`<code>${p}</code>`).length && p !== 'data/');
  assert.deepEqual(unchecked, [], 'path-like cites outside the checked roots');
});

test('the dead-cite check fails closed on a path that does not exist', () => {
  const fake = citedPaths('<p><code>experiments/no-such/preregistration.json</code> and <code>pnpm test</code></p>');
  assert.deepEqual(fake, ['experiments/no-such/preregistration.json'], 'commands are not paths; paths are');
  assert.equal(fake.filter(p => !existsSync(p)).length, 1);
});

test('the methods page is in the sitemap and linked from the experiment list', () => {
  assert.match(readFileSync('site/sitemap.xml', 'utf8'), /<loc>https:\/\/odin-labs-ai\.github\.io\/odin-rnd\/methods\/<\/loc>/);
  assert.match(readFileSync('scripts/experiment-ledger.mjs', 'utf8'), /href="methods\/"/);
});

const WORD = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen'];
/** Throws unless the page's registered-privately paragraph names exactly the experiments PREREG_KIND files as Registered
 * privately, with a matching count word. Tokens locate the unique decoded first id on a real tag, outside script,
 * style, title, textarea, template, noscript, iframe, xmp, noembed and noframes. This list and the tokenizer are not
 * a browser's parser: what a browser's tree construction does with markup elsewhere on the page is not modelled.
 * Its opening tag must be literal and its content a single text token.
 * The paragraph is plain text (no markup) and may use only &amp;, &lt;, &gt;,
 * &quot;, &nbsp; and &thinsp;. A tag, a comment or any other reference, including one without its ';', fails rather
 * than being read in a way that may differ from a browser.
 * Every experiment id is read greedily (EXP, any spacing, every following numeric character), so a longer id such as
 * EXP 0260 is read as itself and fails, never as EXP 026; a digit from another script fails as well. */
function checkRegisteredPrivately(page) {
  const tokens = tokenize(page);
  for (const t of tokens) {
    if (t.kind !== 'tag' || !/^[a-z]/.test(t.name)) continue;
    for (const [name, value] of t.attrs) {
      if (name.toLowerCase() === 'id') assert.doesNotMatch(value ?? '', /&/, 'an id written with a character reference');
    }
  }
  assert.equal((page.match(/registered-privately/gi) ?? []).length, 1, 'exactly one registered-privately paragraph');
  const hidden = new Set(['script', 'style', 'title', 'textarea', 'template', 'noscript', 'iframe', 'xmp', 'noembed', 'noframes']);
  const depth = new Map();
  const matches = [];
  for (const [i, t] of tokens.entries()) {
    if (t.kind !== 'tag' || !/^[a-z]/.test(t.name)) continue;
    const id = t.attrs.find(([name]) => name.toLowerCase() === 'id');
    if (id && decodeCharRefs(id[1] ?? '') === 'registered-privately') {
      matches.push({ i, hidden: [...depth.values()].some(n => n > 0) });
    }
    if (hidden.has(t.name)) depth.set(t.name, Math.max(0, (depth.get(t.name) ?? 0) + (t.closing ? -1 : 1)));
  }
  assert.equal(matches.length, 1, 'exactly one registered-privately paragraph');
  const { i, hidden: insideHidden } = matches[0];
  const opening = tokens[i];
  assert.ok(!insideHidden && !opening.closing && opening.name === 'p' && opening.raw === '<p id="registered-privately">',
    'exactly one registered-privately paragraph');
  assert.ok(opening, 'the page has the registered-privately paragraph');
  const rest = tokens.slice(i + 1).map(t => t.kind === 'text' ? t.text : t.raw).join('');
  const end = rest.indexOf('</p>');
  assert.ok(end > 0, 'the registered-privately paragraph is plain text');
  // Read the full source first so malformed content keeps its existing failure message.
  const source = rest.slice(0, end);
  // Refuse comments and bogus comments before reading ids across them.
  assert.doesNotMatch(source, /<[!?]|<\/(?![A-Za-z])/, 'the registered-privately paragraph is plain text');
  const text = decodeCharRefs(textOf(source));
  const ids = (text.match(/EXP[\s\u00a0\u2009\u202f]*\p{N}+/gu) ?? []).map(id => {
    assert.doesNotMatch(id.match(/\p{N}+$/u)[0], /[^0-9]/, `${id}: an experiment id is written in ASCII digits`);
    return `EXP ${id.match(/\p{N}+$/u)[0]}`;
  });
  const mapped = [...PREREG_KIND].filter(([, kind]) => kind === 'Registered privately').map(([id]) => id).sort();
  for (const id of ids) assert.ok(mapped.includes(id), `${id} is not filed as Registered privately`);
  assert.deepEqual([...new Set(ids)].sort(), mapped, 'the paragraph and scripts/updates.mjs PREREG_KIND name the same experiments');
  const count = WORD[mapped.length];
  assert.ok(source.startsWith(`${count[0].toUpperCase()}${count.slice(1)} experiment${mapped.length === 1 ? ' sits' : 's sit'} between the two`), 'its count matches');
  for (const ref of source.matchAll(/&(?=[#A-Za-z])/g)) {
    const rest = source.slice(ref.index);
    assert.match(rest, /^&(?:amp|lt|gt|quot|nbsp|thinsp);/, `${rest.match(/^\S+/)[0]}: a character reference the check does not read`);
  }
  assert.doesNotMatch(source, /</, 'the registered-privately paragraph is plain text');
  assert.ok(tokens[i + 1]?.kind === 'text' && tokens[i + 2]?.kind === 'tag' &&
    tokens[i + 2].closing && tokens[i + 2].name === 'p' && tokens[i + 2].raw === '</p>',
  'the registered-privately paragraph is plain text');
  return source;
}

test('the paragraph on privately registered plans names exactly the experiments the feed files as Registered privately', () => {
  assert.doesNotThrow(() => checkRegisteredPrivately(html));
  assert.doesNotMatch(html, /One experiment sits between the two/);
  // must fail: a longer id in place of a mapped one, an extra unmapped id, a mapped id left out
  assert.throws(() => checkRegisteredPrivately(html.replaceAll('EXP 026', 'EXP 0260')), /EXP 0260 is not filed/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026’s and EXP 024’s plans')), /EXP 024 is not filed/);
  // must fail: a character reference that displays a longer id (decimal or hex), an id continued across an inline tag,
  // and a digit from another script
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026&#48;’s plan')), /EXP 0260 is not filed/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026&#x30;’s plan')), /EXP 0260 is not filed/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 02&#x26;#54;’s plan')), /EXP 02 is not filed/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 02&amp;#54;’s plan')), /EXP 02 is not filed/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026<span>0</span>’s plan')), /EXP 0260 is not filed/);
  // must fail: markup, even when it leaves the id unchanged here
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026<td>0</td>’s plan')), /the registered-privately paragraph is plain text/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026<!-- > -->0’s plan')), /the registered-privately paragraph is plain text/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026</ p>0’s plan')), /the registered-privately paragraph is plain text/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026<b></b>’s plan')), /the registered-privately paragraph is plain text/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 02٦’s plan')), /written in ASCII digits/);
  const p = /<p id="registered-privately">([^]*?)<\/p>/.exec(html)[0];
  assert.throws(() => checkRegisteredPrivately(html.replace(p,
    '<!--<p id="registered-privately">Two experiments sit between the two: EXP 023, EXP 026.</p>-->' +
    '<p id="registered-privately">Two experiments sit between the two: EXP 023, EXP 0260.</p>')),
  /exactly one registered-privately paragraph/);
  assert.throws(() => checkRegisteredPrivately(html.replace(p,
    '<!--<p id="registered-privately">Two experiments sit between the two: EXP 023, EXP 026.</p>-->' +
    '<p id="registered&#45;privately">Two experiments sit between the two: EXP 023, EXP 0260.</p>')),
  /an id written with a character reference/);
  assert.throws(() => checkRegisteredPrivately(html.replace(p, p.replace('registered-privately', 'registered&#45;privately'))),
    /an id written with a character reference/);
  assert.throws(() => checkRegisteredPrivately(html.replace('</body>', '<p id="registered&#45privately">EXP 0260</p></body>')),
    /an id written with a character reference/);
  assert.throws(() => checkRegisteredPrivately(html.replace('</body>', '<p id="other" iD="any&value">note</p></body>')),
    /an id written with a character reference/);
  assert.doesNotThrow(() => checkRegisteredPrivately(html.replace('</body>', '<!-- <p ID="any&value">note</p> --></body>')));
  const before = html.includes('</main>') ? '</main>' : '</body>';
  assert.throws(() => checkRegisteredPrivately(html.replace(p, '').replace(before, `<template>${p}</template>${before}`)),
    /exactly one registered-privately paragraph/);
  assert.throws(() => checkRegisteredPrivately('<!-- REGISTERED-PRIVATELY -->' + html), /exactly one registered-privately paragraph/);
  assert.throws(() => checkRegisteredPrivately(html.replace(p, p.replaceAll('EXP 023', 'it'))), /name the same experiments/);
  // must fail: references outside the six allowed names, including ones without a semicolon
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026&#48’s plan')), /a character reference the check does not read/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026&#x30’s plan')), /a character reference the check does not read/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026&sup2’s plan')), /a character reference the check does not read/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026&sup2;’s plan')), /a character reference the check does not read/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026&#8203;0’s plan')), /a character reference the check does not read/);
  assert.throws(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026&amp’s plan')), /a character reference the check does not read/);
  assert.doesNotThrow(() => checkRegisteredPrivately(html.replace('EXP 026’s plan', 'EXP 026’s plan &amp; notes')));
});

test('the paragraph\'s EXP 023 times are the ones the EXP 023 note states, and its intervals are computed from them', () => {
  const text = checkRegisteredPrivately(html);
  const note = readFileSync('site/journal/record-lander-backlog-results.html', 'utf8');
  // the EXP 023 note's own times (record-lander-backlog-note.test.mjs pins them to the commit, the capture and the pull request)
  const [, day, committed] = /committed \(<code>[0-9a-f]+<\/code>, (\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})Z\)/.exec(note);
  const [, fetched] = /fetched \(\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})Z\)/.exec(note);
  const [, opened] = /the pull request that opened at (\d{2}:\d{2}:\d{2})Z/.exec(note);
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const [y, mo, d] = day.split('-').map(Number);
  assert.ok(text.includes(`EXP 023’s plan was committed at ${committed} UTC on ${d} ${MONTHS[mo - 1]} ${y} (the freeze commit’s committer time), its counted capture was fetched at ${fetched} UTC, and the plan was published in a pull request opened at ${opened} UTC`));
  const sec = t => t.split(':').map(Number).reduce((a, v) => a * 60 + v, 0);
  const min = (a, b) => Math.round((sec(b) - sec(a)) / 60);
  assert.ok(text.includes(`about ${WORD[min(fetched, opened)]} minutes after the capture and about ${WORD[min(committed, opened)]} minutes after the commit`));
  assert.ok(text.includes(`the gap from committing the plan to publishing it was about ${WORD[min(committed, opened)]} minutes for EXP 023`));
  assert.doesNotMatch(text, /freezing and publishing was minutes/);
});

test('every section the page promises is present', () => {
  for (const id of ['pre-registration', 'freezing', 'spend', 'refutation', 'review', 'reproduce', 'limits']) assert.match(html, new RegExp(`id="${id}"`), id);
  for (const cmd of ['pnpm install --frozen-lockfile', 'pnpm experiment', 'pnpm build', 'pnpm check']) assert.ok(html.includes(cmd), cmd);
});
