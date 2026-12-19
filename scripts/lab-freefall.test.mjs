import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FREEFALL_PIN, FREEFALL_RECORD, freefallProblems, renderFreefall } from './lab-freefall.mjs';
import { sha256 } from './lab-kit.mjs';

const SITE = new URL('../site/', import.meta.url).pathname;
const present = existsSync(join(SITE, FREEFALL_RECORD));
const record = () => JSON.parse(readFileSync(join(SITE, FREEFALL_RECORD), 'utf8'));

/** A copy of the site's lab files with a changed record, pinned again, so only the record's own checks decide. */
function withRecord(mutate) {
  const root = mkdtempSync(join(tmpdir(), 'freefall-lab-'));
  cpSync(join(SITE, 'labs/freefall'), join(root, 'labs/freefall'), { recursive: true });
  const r = record();
  mutate(r);
  const text = `${JSON.stringify(r)}\n`;
  cpSync(join(SITE, 'data/labs/freefall'), join(root, 'data/labs/freefall'), { recursive: true });
  writeFileSync(join(root, FREEFALL_RECORD), text);
  writeFileSync(join(root, FREEFALL_PIN), `${sha256(text)}  results.json\n`);
  return root;
}

test('the committed record renders, passes its checks and the page screen', { skip: !present && 'no record yet' }, () => {
  assert.deepEqual(freefallProblems(record()), []);
  const html = renderFreefall(SITE).pages['labs/freefall/index.html'];
  assert.match(html, /re-run like for like/);
  assert.match(html, /Apple M1 Pro/);
  assert.match(html, /harness that ran them is not in Freefall's public tree/);
  assert.match(html, /only the direct anthropic and gemini routes, chatgpt and ollama are marked "not measured"/);
  assert.doesNotMatch(html, /#1\b/);
});

test('a record whose bytes are not the pinned ones is refused', { skip: !present && 'no record yet' }, () => {
  const root = withRecord(() => {});
  writeFileSync(join(root, FREEFALL_PIN), `${'0'.repeat(64)}  results.json\n`);
  assert.throws(() => renderFreefall(root), /does not pin the sha256/);
  rmSync(root, { recursive: true, force: true });
});

test('a speed re-run called DIFFERENT, or compared on another commit, is refused', { skip: !present && 'no record yet' }, () => {
  const r = record();
  const t = r.tables.find((x) => x.reruns.length);
  if (!t) return;
  t.reruns[0].verdict = 'DIFFERENT';
  assert.ok(freefallProblems(r).some((p) => /SAME or UNRESOLVED/.test(p)));
  const r2 = record();
  const t2 = r2.tables.find((x) => x.reruns.length);
  t2.reruns[0].upstreamCommit = r2.upstream.pinnedCommit;
  assert.ok(freefallProblems(r2).some((p) => /another commit/.test(p)));
});

test("a verdict on today's code, a compared table not re-runnable, or a money field is refused", { skip: !present && 'no record yet' }, () => {
  const r = record();
  if (r.today.length) {
    r.today[0].verdict = 'SAME';
    assert.ok(freefallProblems(r).some((p) => /today's code carries no verdict/.test(p)));
  }
  const r2 = record();
  const shut = r2.tables.find((x) => x.status === 'not-re-runnable');
  shut.reruns = [{ upstreamCommit: shut.publishedIn, verdict: 'SAME' }];
  assert.ok(freefallProblems(r2).some((p) => /never compared/.test(p)));
  const r3 = record();
  r3.recount.planners[0].costPerTask = 1;
  assert.ok(freefallProblems(r3).some((p) => /money/.test(p)));
});

test('the page refuses text the screen does not pass, such as an outside link', { skip: !present && 'no record yet' }, () => {
  const root = withRecord((r) => {
    r.tables[0].reason = 'See https://example.com/elsewhere for why.';
  });
  assert.throws(() => renderFreefall(root), /a link to somewhere other than this lab/);
  rmSync(root, { recursive: true, force: true });
});

test('the lab is listed in the sitemap', () => {
  assert.match(readFileSync(join(SITE, 'sitemap.xml'), 'utf8'), /\/labs\/freefall\/<\/loc>/);
});
