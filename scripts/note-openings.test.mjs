// Plain openings on every field note, and each plan paired with its result (mission rnd-site-human PR 4, 2026-11-17; the
// founder found the site "too technical / jargon" and "hard to navigate"; PLAN A4). Each note opens, right after its own
// header, with In short (two plain sentences), What we found (for a plan not run yet: what would count as a yes), Why it
// matters and a one-line Limit, then the note as its generator wrote it; the record's identifiers sit, verbatim, in closed
// "How we checked" folds (scripts/note-openings.mjs, run by scripts/site-sections.mjs, from site/data/note-openings.json).
// The renderer's own refusals are also tested on their own in scripts/plain-opening.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtCopy } from './test-build.mjs';
import { bannedIn, jargon, plainBanned } from './plain-words.mjs';
import { blockText, CHECKED_OPEN, CHECKED_SUMMARY, elementEnd, glossaryIds, pageLinks, renderOpening, resolveHref, siteReader, statesNumber } from './lab-pages.mjs';
import { foldNoteChecks, NOTE_OPENING_SECTION, NOTE_OPENINGS_CONFIG, notePairs, noteStage, openNote, openNotePages, withoutNoteOpening } from './note-openings.mjs';
import { renderJournalIndex } from './site-sections.mjs';

const config = JSON.parse(readFileSync(join('site', NOTE_OPENINGS_CONFIG), 'utf8'));
const notes = readdirSync('site/journal').filter(n => n.endsWith('.html')).map(n => `journal/${n}`).sort();
const read = siteReader('site');
const ids = glossaryIds('site');
const banned = [...jargon, ...plainBanned];
const openingOf = html => html.match(NOTE_OPENING_SECTION)?.[0];
const sample = { short: 'We asked a plain question. The answer was plain too.', found: [[{ quote: 'caught 26 of 60' }]], why: 'It helps you choose.', limit: 'Our own cases.' };
const notePage = (body, header = '<header class="article-header"><h1>A note</h1><p class="article-meta">RESEARCH NOTE</p></header>') =>
  `<!doctype html><html><body><main id="main" class="article-shell"><a class="article-back" href="../journal/">Back</a>${header}<article class="article-body">${body}</article></main></body></html>`;
const BODY = '<h2>The result</h2><p>The model caught 26 of 60 tries.</p><p>This page is rendered from results.json, whose sha256 is 1f3c2b9a8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a.</p><p>Records keep commit 3e35e4e274932a61bc0d92f378f8d506a9bb4ce0 too.</p><ul><li>One plain item.</li><li>Pinned at 55cf4c4ebb4ebe31b2550e8bdf3bd21b99753851.</li></ul><p>The verdict stands, at commit 5d056765aa01.</p>';

test('every field note has an opening in the config, and the config names no other page', () => {
  assert.deepEqual(Object.keys(config.notes).sort(), notes);
  assert.ok(notes.length >= 24, 'twenty-four notes or more');
});

test('the opening fails closed on a note as on a lab page: a number in plain words, a quote the note does not hold, a banned word, a third sentence, a plan flag that is not true', () => {
  const pageText = 'The model caught 26 of 60 tries.';
  const render = change => renderOpening(read, 'journal/x.html', { ...sample, ...change }, { pageText, up: '../', glossaryIds: ids });
  assert.ok(render({}));
  assert.throws(() => render({ why: 'It helps you choose from 4 models.' }), /plain words state a number/);
  assert.throws(() => render({ why: 'It helps both of you choose.' }), /plain words state a number/);
  assert.throws(() => render({ found: [[{ quote: 'caught 27 of 60' }]] }), /the note no longer says|the page no longer says/);
  assert.throws(() => render({ why: 'It was pre-registered.' }), /banned lab word/);
  assert.throws(() => render({ limit: 'Our own fixtures.' }), /banned lab word/);
  assert.throws(() => render({ short: 'We asked. We answered. We said more.' }), /two sentences/);
  assert.throws(() => render({ plan: 'yes' }), /'plan' is true or absent/);
  assert.throws(() => render({ price: 'none' }), /unknown field/);
  assert.match(render({ plan: true }), /<h3 class="lab-opening-head" id="opening-found">Not run yet: what would count as a yes<\/h3>/);
  const paired = [{ plan: { href: 'journal/x.html', label: 'EXP 009: the plan' }, result: { href: 'journal/y.html', label: 'its result' } }];
  assert.match(render({ plan: true, pairs: paired }), /<h3 class="lab-opening-head" id="opening-found">The plan: what would count as a yes<\/h3>/);
  assert.match(render({}), /^<section class="note-opening lab-opening" id="in-short" aria-labelledby="in-short-title"><h2 id="in-short-title">In short<\/h2>/);
});

test('a note opens right after its own header, and taking the opening and the folds out gives back the note byte for byte', () => {
  const page = notePage(BODY);
  const out = openNote(read, 'journal/x.html', page, sample, { ids });
  const header = out.indexOf('</header>', out.indexOf('<header class="article-header"')) + '</header>'.length;
  assert.ok(out.startsWith('<section class="note-opening', header), 'the opening follows the header');
  assert.ok(out.indexOf('id="in-short"') < out.indexOf('<article class="article-body">'), 'before the note');
  assert.equal(withoutNoteOpening(out), page, 'nothing reworded or removed');
  assert.equal(foldNoteChecks(foldNoteChecks(page)), foldNoteChecks(page), 'folding twice changes nothing');
  assert.throws(() => openNote(read, 'journal/x.html', out, sample, { ids }), /already has an opening/);
  assert.match(blockText(openingOf(out)), /the record’s identifiers sit under “How we checked”/);
  const plain = notePage('<p>No identifier here. The model caught 26 of 60 tries.</p>');
  assert.doesNotMatch(blockText(openingOf(openNote(read, 'journal/x.html', plain, sample, { ids }))), /How we checked/, 'no fold, no promise of one');
});

test('the folds: a provenance line, a hash or a commit goes under How we checked; headings, plain lines and a verdict stay in view; a list keeps its plain items', () => {
  const out = foldNoteChecks(notePage(BODY));
  const visible = out.replace(/<details\b[\s\S]*?<\/details>/g, ' ');
  assert.match(visible, /<h2>The result<\/h2>/);
  assert.match(visible, /The model caught 26 of 60 tries\./);
  assert.match(visible, /The verdict stands, at commit 5d056765aa01\./, 'a verdict stays in view, identifiers and all');
  assert.match(visible, /<li>One plain item\.<\/li>/);
  assert.doesNotMatch(visible, /This page is rendered from/);
  assert.doesNotMatch(visible, /3e35e4e274932a61bc0d92f378f8d506a9bb4ce0|55cf4c4ebb4ebe31b2550e8bdf3bd21b99753851/);
  // The two neighbouring provenance paragraphs share one fold; the list item's text is folded inside its <li>.
  assert.equal(out.split(CHECKED_OPEN).length - 1, 2);
  assert.match(out, /<li><details class="method-details lab-checked"><summary>How we checked/);
  for (const at of [...out.matchAll(/<details class="method-details lab-checked">/g)].map(m => m.index)) {
    const fold = out.slice(at, elementEnd(out, at));
    assert.ok(fold.startsWith(CHECKED_OPEN), `each fold is titled "${CHECKED_SUMMARY}", closed`);
    assert.doesNotMatch(fold.slice(0, fold.indexOf('</summary>')), /\bopen\b/);
  }
});

test('the folds: a dated amendment stays in view with its identifiers; "amended" in a pin line does not keep it in view', () => {
  const out = foldNoteChecks(notePage('<p><strong>Amended 01 Oct 2026.</strong> Pinned at 55cf4c4ebb4ebe31b2550e8bdf3bd21b99753851.</p><p>The amended call, pinned at 3e35e4e274932a61bc0d92f378f8d506a9bb4ce0.</p>'));
  const visible = out.replace(/<details\b[\s\S]*?<\/details>/g, ' ');
  assert.match(visible, /Amended 01 Oct 2026\./);
  assert.doesNotMatch(visible, /The amended call/);
});

test('the folds: a run that was lost, refused, inconclusive or incomplete stays in view with its identifiers', () => {
  for (const said of ['Its verdict was lost', 'The record was refused', 'Did it write? Refused', 'The run was ultimately refused', 'The service refused the record', 'One was not refused; the other was refused','Verdict: inconclusive', 'The run is incomplete',
    'Independent validation was refused', 'A mismatching hash caused the record to be refused', 'The verdict was lost; the matching record hash is kept', 'A mismatching hash failed the run', 'A non-matching hash failed the run', 'Independent validation failed']) {
    const page = notePage(`<p>${said} (run 12345678901).</p>`);
    assert.equal(foldNoteChecks(page), page, said);
  }
});

test('the folds: "not refused" and "I47 refused by the client" alone do not keep a block in view', () => {
  for (const said of ['was not <em>refused</em>', 'was not&nbsp;refused']) assert.ok(foldNoteChecks(notePage(`<p>The call ${said} (run 12345678901).</p>`)).includes(CHECKED_OPEN), said);
  const cells = notePage('<table><tr><td>Run 12345678901</td><td>Not</td><td>Refused</td></tr></table>');
  assert.equal(foldNoteChecks(cells), cells, 'two cells do not make the phrase');
  for (const said of ['19/19 controls worked, R28 ran, not refused, I47 refused by the client', 'The call was not refused']) {
    const block = `<p>${said} (run 12345678901).</p>`, out = foldNoteChecks(notePage(block));
    assert.ok(out.includes(`${CHECKED_OPEN}${block}`), said);
  }
});

// The first probe line (15/16 controls) also says a control failed, so it stays in view by that word.
test('the lost run on the nina note stays in view, and its probe lines stay folded', () => {
  const html = foldNoteChecks(readFileSync('site/journal/nina-reviews-the-change.html', 'utf8'));
  const folds = [...html.matchAll(/<details\b/g)].map(m => [m.index, elementEnd(html, m.index)]);
  const inFold = at => folds.some(([a, b]) => a < at && at < b);
  const lost = html.indexOf('its record was refused at write time and its verdict lost');
  assert.ok(lost > 0 && !inFold(lost), 'the lost run is in view');
  const probes = [...html.matchAll(/19\/19 controls worked, R28 ran, not refused/g)].map(m => m.index);
  assert.ok(probes.length > 0 && probes.every(inFold), 'the probe lines are folded');
});

test('the folds: an item that would fold together with a list it holds is refused; one that stays in view is not', () => {
  const hash = '55cf4c4ebb4ebe31b2550e8bdf3bd21b99753851';
  for (const item of [`A finding.<ul><li>A plain one.</li><li>Pinned at ${hash}.</li></ul>`, `Pinned at ${hash}.<ol><li>A plain one.</li></ol>`, `Pinned at ${hash}.<UL><LI>A plain one.</LI></UL>`]) {
    assert.throws(() => foldNoteChecks(notePage(`<ul><li>${item}</li></ul>`), 'journal/x.html'), /journal\/x\.html has a list inside a list item that cites an identifier/, item);
    const folded = notePage(`<details><summary>Records</summary><ul><li>${item}</li></ul></details>`);
    assert.equal(foldNoteChecks(folded), folded, 'already inside a fold');
  }
  for (const html of ['<blockquote>Run 12345678901.<dl><dt>Finding</dt><dd>Plain finding.</dd></dl></blockquote>', '<ul><li>Run 12345678901.<dl><dt>Finding</dt><dd>Plain finding.</dd></dl></li></ul>']) assert.throws(() => foldNoteChecks(notePage(html), 'journal/x.html'), /journal\/x\.html has a list inside a (?:block|list item) that cites an identifier/, html);
  const quoted = notePage('<blockquote>Run 12345678901.<ul><li>Parent<ul><li>Plain finding.</li></ul></li></ul></blockquote>');
  assert.throws(() => foldNoteChecks(quoted, 'journal/x.html'), /journal\/x\.html has a list inside a block that cites an identifier/);
  const plain = notePage('<ul><li>A finding.<ul><li>A plain one.</li></ul></li></ul>');
  assert.equal(foldNoteChecks(plain), plain);
  // The outer item states a failure and stays in view; only the nested list, which is all identifiers, folds.
  const nested = `<ul><li>Pinned at ${hash}.</li></ul>`;
  assert.ok(foldNoteChecks(notePage(`<ul><li>It failed.${nested}</li></ul>`)).includes(`<ul><li>It failed.${CHECKED_OPEN}${nested}`));
});

test('the folds: in a mixed list, an item whose whole content is one citing paragraph is folded, and unfolding gives the bytes back', () => {
  const page = notePage('<ul><li><p>Pinned at 55cf4c4ebb4ebe31b2550e8bdf3bd21b99753851.</p></li><li>One plain item.</li></ul>');
  const out = foldNoteChecks(page);
  const visible = out.replace(/<details\b[\s\S]*?<\/details>/g, ' ');
  assert.doesNotMatch(visible, /55cf4c4ebb4ebe31b2550e8bdf3bd21b99753851/, 'the cited paragraph is folded');
  assert.match(visible, /<li>One plain item\.<\/li>/);
  assert.equal(out.split(CHECKED_OPEN).length - 1, 1, 'one fold, not two');
  assert.equal(withoutNoteOpening(out), page, 'nothing reworded or removed');
});

test('the folds keep every committed note\'s text: unfolded, each is byte for byte the committed page, and every hash is still on it', () => {
  for (const rel of notes) {
    const page = readFileSync(join('site', rel), 'utf8');
    const folded = foldNoteChecks(page, rel);
    assert.equal(withoutNoteOpening(folded), page, `${rel}: nothing reworded or removed`);
    for (const h of page.match(/\b[0-9a-f]{40,64}\b/g) ?? []) assert.ok(folded.includes(h), `${rel}: ${h.slice(0, 12)} kept`);
    const body = folded.slice(folded.indexOf('<article class="article-body">'));
    for (const at of [...body.matchAll(/<details class="method-details lab-checked">/g)].map(m => m.index)) {
      assert.doesNotMatch(body.slice(at, elementEnd(body, at)), /<h[1-6]\b/, `${rel}: no heading inside a fold`);
    }
  }
});

test('the plain words of every opening carry no digit and no number word, and no banned lab word, quotes included; In short is two sentences', () => {
  for (const [rel, o] of Object.entries(config.notes)) {
    for (const part of ['short', 'found', 'why', 'limit']) {
      const segments = part === 'found' ? o.found.flat() : [o[part]].flat();
      for (const s of segments) {
        if (typeof s === 'string') assert.ok(!statesNumber(s), `${rel} ${part}: "${s}" states a number`);
        else assert.ok(s.quote !== undefined || s.value || s.window, `${rel} ${part}: a segment is words, a quote, a value or a window`);
        if (typeof s === 'string' || s.quote) assert.deepEqual(bannedIn(typeof s === 'string' ? s : s.quote, banned), [], `${rel} ${part}`);
      }
    }
    assert.ok(o.found.length >= 1 && o.found.length <= 3, `${rel}: one to three findings`);
    if (o.plan !== undefined) assert.equal(o.plan, true, `${rel}: plan is true or absent`);
    const short = [o.short].flat().map(s => (typeof s === 'string' ? s : s.quote)).join('');
    assert.equal(short.split(/(?<=[.?!])\s+(?=[A-Z])/).length, 2, `${rel}: In short is two sentences`);
  }
});

test('plans and results: each pair is published, each result links back to its plan in its own text, and EXP 009\'s plan is the one page whose own text never linked its result', () => {
  const pairs = notePairs(config);
  assert.ok(pairs.length >= 10);
  const unlinked = [];
  for (const p of pairs) {
    for (const href of [p.plan, p.result]) assert.ok(existsSync(join('site', href)), `${p.exp}: ${href} is published`);
    assert.ok(config.notes[p.result], `${p.exp}: its result is a field note with an opening`);
    assert.ok(pageLinks(readFileSync(join('site', p.result), 'utf8'), p.result, p.plan), `${p.result} links back to its plan ${p.plan}`);
    if (p.plan.endsWith('.html') && !pageLinks(readFileSync(join('site', p.plan), 'utf8'), p.plan, p.result)) unlinked.push(p.exp);
  }
  assert.deepEqual(unlinked, ['EXP 009'], 'the opening is the link for EXP 009; every other plan page already linked its result');
  assert.equal(config.notes['journal/composable-harness-pre-registration.html'].plan, true);
  assert.equal(noteStage('journal/composable-harness-pre-registration.html', config), 'Plan, result published');
  assert.equal(noteStage('journal/composable-harness-results.html', config), 'Result');
  assert.equal(noteStage('journal/latent-handoff-pre-registration.html', config), 'Plan, not run yet');
  assert.equal(noteStage('journal/why-open-the-floor.html', config), null);
});

test('the notes list says where each note stands in its pair, in words; without stages it is as before', () => {
  const items = [
    { type: 'note', id: 'note-a', title: 'The plan', date: '2026-10-03', stage: 'note', summary: 'Plan.', href: 'journal/composable-harness-pre-registration.html' },
    { type: 'note', id: 'note-b', title: 'The result', date: '2026-10-09', stage: 'note', summary: 'Result.', href: 'journal/composable-harness-results.html' },
  ];
  const stages = new Map(items.map(i => [i.href, noteStage(i.href, config)]));
  const html = renderJournalIndex(items, { stages });
  assert.match(html, /<span class="update-kind technical">FIELD NOTE · RESULT<\/span>/);
  assert.match(html, /<span class="update-kind technical">FIELD NOTE · PLAN, RESULT PUBLISHED<\/span>/);
  assert.equal(renderJournalIndex(items), renderJournalIndex(items, { stages: null }));
});

test('as built: EXP 006\'s dated amendment and EXP 005-verdict paragraphs stay in view, outside every "How we checked" fold', { timeout: 600_000 }, () => {
  const html = readFileSync(join(builtCopy(), 'dist', 'journal/nina-reviews-the-change.html'), 'utf8');
  const at = html.indexOf('<p><strong>Amended 01 Oct 2026, before any counted run.</strong>');
  assert.ok(at > 0, 'the built note holds its amendment paragraph');
  const verdict = html.indexOf('<p>EXP 005&#39;s results:');
  assert.ok(verdict > 0, 'the built note holds its EXP 005-verdict paragraph');
  for (const m of html.matchAll(/<details class="method-details lab-checked"[^>]*>/g)) {
    assert.ok(at < m.index || at >= elementEnd(html, m.index), 'the amendment paragraph is not inside a fold');
    assert.ok(verdict < m.index || verdict >= elementEnd(html, m.index), 'the EXP 005-verdict paragraph is not inside a fold');
  }
});

test('openNotePages leaves a test dist without the config\'s notes alone, and refuses an unconfigured note when required', () => {
  const dir = mkdtempSync(join(tmpdir(), 'note-openings-'));
  try {
    mkdirSync(join(dir, 'journal'));
    writeFileSync(join(dir, 'journal/other.html'), notePage('<p>x</p>'));
    assert.deepEqual(openNotePages({ distDir: dir }), []);
    assert.equal(readFileSync(join(dir, 'journal/other.html'), 'utf8'), notePage('<p>x</p>'));
    assert.throws(() => openNotePages({ distDir: dir, required: true }), /no opening for journal\/other\.html/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('as built: every note opens with the four parts in order, right after its header; plans and results link each other; the folds are closed', { timeout: 600_000 }, () => {
  const dist = join(builtCopy(), 'dist');
  assert.deepEqual(JSON.parse(readFileSync(join(dist, 'data/note-openings.json'), 'utf8')), config, 'the built data is the committed config');
  for (const rel of notes) {
    const html = readFileSync(join(dist, rel), 'utf8');
    const opening = openingOf(html);
    assert.ok(opening, `${rel}: has an opening`);
    assert.equal(html.split('id="in-short"').length - 1, 1, `${rel}: one opening`);
    // Right after the note's own header: only its "On this page" list may sit between them.
    const header = html.indexOf('</header>', html.indexOf('<header class="article-header"')) + '</header>'.length;
    const between = html.slice(header, html.indexOf(opening)).replace(/<nav class="toc[\s\S]*?<\/nav>/, '').trim();
    assert.equal(between, '', `${rel}: the opening follows the header`);
    assert.ok(html.indexOf(opening) < html.indexOf('<article class="article-body">'), `${rel}: before the note`);
    const text = blockText(opening);
    let at = -1;
    const planHead = notePairs(config).some(p => p.plan === rel) ? 'The plan: what would count as a yes' : 'Not run yet: what would count as a yes';
    for (const part of ['In short', config.notes[rel].plan ? planHead : 'What we found', 'Why it matters', 'Limit:']) {
      const next = text.indexOf(part, at + 1);
      assert.ok(next > at, `${rel}: "${part}" comes next`);
      at = next;
    }
    const short = blockText(opening.match(/<p class="lab-opening-short">([\s\S]*?)<\/p>/)[1]);
    assert.equal(short.split(/(?<=[.?!])\s+(?=[A-Z])/).length, 2, `${rel}: In short is two sentences`);
    assert.ok(short.split(/\s+/).length <= 60, `${rel}: In short is short`);
    assert.deepEqual(bannedIn(text, banned), [], `${rel}: no banned lab word in the opening`);
    assert.equal(opening.match(/<p class="lab-limit lab-opening-limit"><strong>Limit:<\/strong>/g)?.length, 1, `${rel}: one limit line`);
    for (const m of opening.matchAll(/\shref="([^"]+)"/g)) {
      const [path, hash] = m[1].split('#');
      const target = resolveHref(rel, path);
      assert.ok(existsSync(join(dist, target)), `${rel}: ${m[1]} lands on a built file`);
      if (hash) assert.ok(readFileSync(join(dist, target), 'utf8').includes(`id="${hash}"`), `${rel}: ${m[1]} lands on its anchor`);
    }
    for (const [phrase, entry] of Object.entries(config.notes[rel].glossary ?? {})) {
      assert.equal(opening.split(`href="../methods/#glossary-${entry}">${phrase}</a>`).length - 1, 1, `${rel}: '${phrase}' links its glossary entry at its first use`);
    }
    for (const f of html.matchAll(/<details class="method-details lab-checked"[^>]*>/g)) {
      assert.doesNotMatch(f[0], /\bopen\b/, `${rel}: a "${CHECKED_SUMMARY}" fold is closed`);
      assert.ok(html.startsWith(CHECKED_OPEN, f.index), `${rel}: a closed "${CHECKED_SUMMARY}" fold`);
    }
  }
  for (const p of notePairs(config)) {
    const result = readFileSync(join(dist, p.result), 'utf8');
    assert.ok(pageLinks(openingOf(result), p.result, p.plan), `${p.result}: its opening links its plan`);
    assert.ok(pageLinks(result, p.result, p.plan), `${p.result} links its plan`);
    if (p.plan.endsWith('.html')) {
      const plan = readFileSync(join(dist, p.plan), 'utf8');
      assert.ok(pageLinks(openingOf(plan), p.plan, p.result), `${p.plan}: its opening links its result`);
    }
  }
  const journal = readFileSync(join(dist, 'journal/index.html'), 'utf8');
  const kindOf = href => /<span class="update-kind technical">([^<]*)<\/span>/.exec(journal.split(`<a href="../${href}">`)[1] ?? '')?.[1];
  assert.match(kindOf('journal/composable-harness-pre-registration.html'), / · PLAN, RESULT PUBLISHED$/);
  assert.match(kindOf('journal/composable-harness-results.html'), / · RESULT$/);
  assert.match(kindOf('journal/latent-handoff-pre-registration.html'), / · PLAN, NOT RUN YET$/);
});
