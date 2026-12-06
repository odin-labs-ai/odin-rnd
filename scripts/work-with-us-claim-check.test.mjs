// The "Check your tool's claim" offer on Work with us, and its public issue form.
// A claim check is the small front door to the Agent Acceptance Bench: one claim, days, one receipt page.
// The page stays inside the publication standard (no "prove"), carries no money figure, and links
// only to paths that exist on main.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const page = readFileSync('site/work-with-us/index.html', 'utf8');
const section = (page.match(/<section[^>]*id="claim-check"[\s\S]*?<\/section>/) || [''])[0];
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&rsquo;|’/g, "'").replace(/\s+/g, ' ');

test('Work with us offers a claim check under its public label', () => {
  assert.ok(section, 'a <section id="claim-check"> exists');
  assert.match(section, /<h2 id="claim-check-title">Check your tool(’|&rsquo;|')s claim\.<\/h2>/);
  const words = text(section);
  for (const part of ['one claim', 'test set', 'held, refuted or inconclusive', 'receipt page', 'commands to run it again',
    'in the open', 'under NDA', 'five working days', 'covers only the claim and the test set we agreed'])
    assert.ok(words.includes(part), `claim-check section says: ${part}`);
});

test('the claim check states its stop rules before anything runs', () => {
  const words = text(section);
  assert.ok(words.includes('Stop rules'), 'a named stop-rules block');
  for (const rule of ['licence', 'can come out refuted', 'model calls', 'spend limit', 'frozen', 'at most five working days'])
    assert.ok(words.includes(rule), `stop rules mention: ${rule}`);
});

test('the claim check leads on to the Agent Acceptance Bench and the publication standard', () => {
  assert.match(section, /href="#bench-title"/);
  assert.match(page, /<h2 id="bench-title">/);
  assert.match(section, /href="\.\.\/methods\/#publication-standard"/);
  // Only paths on main: no link to a claim-check page or doc that has not landed yet.
  assert.doesNotMatch(section, /href="[^"]*claim-checks/);
});

test('a claim check takes days; an engagement takes months', () => {
  assert.ok(text(page).includes('A claim check takes days; an engagement takes months'), 'hero lead');
  assert.doesNotMatch(page, /Engagements run over months, scoped together, by proposal\./);
  assert.match(page, /<meta name="description" content="[^"]*A claim check takes days; an engagement takes months/);
});

test('the offer names no amount and never promises to prove a tool', () => {
  assert.doesNotMatch(section, /[€$£]\s?\d|\d\s?(EUR|USD|GBP|euro|dollar)/i, 'no money figure');
  assert.doesNotMatch(text(section), /\bprov(e|en|es|ing)\b/i, 'publication standard: no "prove"');
  // The price line is one sentence with no amount.
  assert.ok(text(section).includes('The first three claim checks are free; after that, a claim check has a fixed price, agreed before we start.'));
});

test('a public issue form asks for one claim and warns against private material', () => {
  const file = '.github/ISSUE_TEMPLATE/claim-check.yml';
  assert.ok(existsSync(file), file);
  const form = readFileSync(file, 'utf8');
  assert.match(form, /^name: Check your tool's claim$/m);
  for (const id of ['claim', 'source', 'tool', 'test-set', 'refutes'])
    assert.match(form, new RegExp(`^    id: ${id}$`, 'm'), `field ${id}`);
  assert.equal((form.match(/required: true/g) || []).length, 5, 'claim, source, tool, refutes and the public-issue box are required');
  assert.match(form, /This issue is public/);
  assert.match(form, /contact@odin-labs\.ai/);
  assert.doesNotMatch(form, /[€$£]\s?\d/);
  assert.doesNotMatch(form, /\bprov(e|en|es|ing)\b/i);
});
