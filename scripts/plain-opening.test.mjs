// The plain-opening renderer (renderOpening in scripts/lab-pages.mjs) on its own. It came with the lab-page openings of
// mission rnd-site-human PR 3 (odin-rnd draft #264). The lab-page block was not shipped: on the built pages, 9 of its 48
// lines repeated the hero and 23 repeated "What it is.", which follows it. The field-note openings (PR 4, draft #270,
// scripts/note-openings.mjs) are what render with it now. These two tests are #264's scripts/lab-openings.test.mjs tests
// of the renderer, verbatim; the page-level tests went with the lab-page block.
import test from 'node:test';
import assert from 'node:assert/strict';
import { blockText, glossaryIds, renderOpening, siteReader } from './lab-pages.mjs';

const read = siteReader('site');
const ids = glossaryIds('site');
const sample = { short: 'We asked a plain question. The answer was plain too.', found: [[{ quote: 'caught 26 of 60' }]], why: 'It helps you choose.', limit: 'Our own cases.' };
const pageText = 'The model caught 26 of 60 tries. A broker served it.';

test('the opening fails closed: a number in plain words, a quote the page does not hold, a glossary phrase not used or not in the glossary, a banned word, a third sentence', () => {
  assert.ok(renderOpening(read, 'sample', sample, { pageText, glossaryIds: ids }));
  const refuses = (change, pattern) => assert.throws(() => renderOpening(read, 'sample', { ...sample, ...change }, { pageText, glossaryIds: ids }), pattern);
  refuses({ why: 'It helps you choose from 4 models.' }, /plain words state a number/);
  refuses({ why: 'It helps you choose between two models.' }, /plain words state a number/);
  refuses({ found: [[{ quote: 'caught 27 of 60' }]] }, /the page no longer says/);
  refuses({ glossary: { reseller: 'broker' } }, /not used in the plain words/);
  refuses({ why: 'A broker helps you choose.', glossary: { broker: 'no-such-entry' } }, /not on How we test/);
  refuses({ why: 'It shows where the frontier lies.' }, /banned lab word/);
  refuses({ why: 'It was pre-registered.' }, /banned lab word/);
  refuses({ limit: 'Our own fixtures.' }, /banned lab word/);
  refuses({ short: 'We asked a question. We answered it. We said more.' }, /two sentences/);
  refuses({ found: [] }, /one to three findings/);
  refuses({ price: 'none' }, /unknown field/);
});

test('a glossary phrase links its first use in the opening only, a quote\'s words unchanged', () => {
  const html = renderOpening(read, 'sample', { ...sample, why: 'A broker served it, and the broker billed it.', limit: [{ quote: 'A broker served it.' }], glossary: { broker: 'broker' } }, { pageText, glossaryIds: ids });
  assert.equal(html.split('href="../../methods/#glossary-broker"').length - 1, 1);
  assert.match(html, /<p class="lab-opening-why">A <a class="glossary-link" href="\.\.\/\.\.\/methods\/#glossary-broker">broker<\/a> served it, and the broker billed it\.<\/p>/);
  assert.match(blockText(html), /Limit: A broker served it\./);
});
