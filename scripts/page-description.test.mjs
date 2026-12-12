import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { DESCRIPTION_LIMIT, DESCRIPTION_MIN, trimDescription, trimDescriptionsToDist, trimPageDescription } from './page-description.mjs';
import { fragmentText } from './site-chrome.mjs';
import { builtCopy } from './test-build.mjs';

// RND-LIVE-02 (live audit 28 Nov 2026): nine pages carried meta descriptions of 349 to 519 characters, which search
// results and link unfurlers cut mid-sentence. The build now shortens every description above 160 characters from its
// own text (scripts/page-description.mjs).

const page = description => `<!doctype html><html lang="en"><head><title>T</title><meta name="description" content="${description}"><meta property="og:image" content="x"></head><body><p>Body.</p></body></html>`;

test('a description that fits is unchanged; a long one keeps whole sentences from the start', () => {
  assert.equal(trimDescription('Short and whole.'), 'Short and whole.');
  const exact = 'x'.repeat(DESCRIPTION_LIMIT);
  assert.equal(trimDescription(exact), exact, 'exactly the limit fits');
  const s1 = 'The first sentence says what the page is, in plain words, and it is long enough to stand alone here.'; // 100
  const s2 = 'The second sentence adds a detail that would push the description past the limit of search results.';
  assert.equal(trimDescription(`${s1} ${s2}`), s1);
  const q = 'Does a question count as a sentence end for this rule, when the page asks one first and then explains?';
  assert.equal(trimDescription(`${q} ${s2}`), q);
  // Decimals, versions and a possessive are not sentence ends.
  const d = 'Claude Opus 5.5 paid 24.7 cents and GPT-6 Luna paid 4.3 cents per case fixed, on the same eight tasks in a sandbox.';
  assert.equal(trimDescription(`${d} ${s2}`), d);
});

test('the site label is dropped first, as the site index does, because the title already names the site', () => {
  const body = 'EXP 005, measured 29 Sep 2026: the claim is refuted; the reviewer met the bar, and the spotlight is held.';
  assert.equal(trimDescription(`Field notes from Odin R&D. ${body} Pre-registered 26 Sep 2026; amendment 01 28 Sep 2026, amendment 02 28 Sep 2026.`), body);
  assert.equal(trimDescription(`Odin R&D. ${body} ${'More words here. '.repeat(4)}`), `${body} More words here. More words here. More words here.`, 'whole sentences while they fit');
  const fits = `${body} It stays whole, with nothing cut.`; // 139 characters: over the limit only with the label
  assert.equal(trimDescription(`Field notes from Odin R&D. ${fits}`), fits, 'the label alone pushed it over: dropping it is enough');
});

test('a first sentence longer than the limit is cut at a clause, else a word, else (one unbroken token) at the limit, and marked', () => {
  const long = 'Three arms did eight real coding tasks from our repository three times each in a sealed sandbox: a frozen table copied from our routing rule, always Claude Opus 5.5, and always GPT-6 Luna.';
  const out = trimDescription(long);
  assert.equal(out, 'Three arms did eight real coding tasks from our repository three times each in a sealed sandbox: a frozen table copied from our routing rule…');
  const words = `${'word '.repeat(60)}end.`;
  const cut = trimDescription(words);
  assert(cut.length <= DESCRIPTION_LIMIT && cut.endsWith('word…'), cut);
  const unbroken = 'x'.repeat(400);
  assert.equal(trimDescription(unbroken), `${'x'.repeat(DESCRIPTION_LIMIT - 1)}…`);
  // A short first sentence is not enough on its own: the cut goes into the second.
  const thin = `Odin Labs. ${'A second sentence that runs on and on, with clauses, and more clauses, '.repeat(4)}end.`;
  const thinOut = trimDescription(thin);
  assert(thinOut.length >= DESCRIPTION_MIN && thinOut.length <= DESCRIPTION_LIMIT && thinOut.endsWith('…'), thinOut);
  assert.throws(() => trimDescription('x', 80, 90), /0 < min < limit/);
});

test('the page tag is re-escaped from decoded text, and measured in decoded characters', () => {
  // 150 visible characters with escapes that make the raw attribute longer than 160: it fits, so it is not touched.
  const fits = `${'a'.repeat(140)} R&amp;D &#39;x&#39;`;
  assert.equal(fragmentText(fits).length <= DESCRIPTION_LIMIT, true);
  const same = page(fits);
  assert.equal(trimPageDescription(same).html, same);
  const long = `Field notes from Odin R&amp;D. The pre-registration of EXP 011, published before any item: does nina&#39;s reviewer tell &lt;violating&gt; changes from clean ones better than the frozen tools, with both held to a false-reject rate of at most 15%? More.`;
  const { html, after } = trimPageDescription(page(long), 'x.html');
  assert(after.length <= DESCRIPTION_LIMIT);
  const content = /<meta name="description" content="([^"]*)">/.exec(html)[1];
  assert.equal(fragmentText(content), after, 'the attribute decodes to the shortened text');
  assert.doesNotMatch(content, /&(?!amp;|lt;|gt;|quot;|#39;)/, 'every & in the attribute starts an escape');
  assert(html.endsWith('<meta property="og:image" content="x"></head><body><p>Body.</p></body></html>'), 'nothing else moves');
  assert.throws(() => trimPageDescription(page('a').replace('</head>', '<meta name="description" content="b"></head>'), 'two.html'), /two\.html has 2 meta descriptions/);
  assert.equal(trimPageDescription('<html><head><title>T</title></head></html>').after, null);
});

test('a meta description with content before name, or closed with "/>", throws instead of escaping the shortening', () => {
  const long = 'x '.repeat(200).trim();
  const reversed = `<!doctype html><html><head><title>T</title><meta content="${long}" name="description"></head><body></body></html>`;
  assert.throws(() => trimPageDescription(reversed, 'reversed.html'), /reversed\.html has an unrecognised meta description form/);
  const selfClosed = `<!doctype html><html><head><title>T</title><meta name="description" content="${long}" /></head><body></body></html>`;
  assert.throws(() => trimPageDescription(selfClosed, 'closed.html'), /closed\.html has an unrecognised meta description form/);
  // A short description in the exact form, beside twitter:description and og:description, still passes untouched.
  const ok = page('Short.').replace('</head>', '<meta name="twitter:description" content="Short."><meta property="og:description" content="Short."></head>');
  assert.equal(trimPageDescription(ok).html, ok);
});

test('the dist pass refuses a shortening that makes two pages the same', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-description-'));
  try {
    const shared = 'The same opening sentence on two different pages, long enough that nothing else would fit beside it here.';
    mkdirSync(join(dir, 'a'));
    writeFileSync(join(dir, 'a', 'index.html'), page(`${shared} One ending that differs and runs past the limit of what search results show today.`));
    writeFileSync(join(dir, 'b.html'), page(`${shared} Another ending that differs and runs past the limit of what search results show today.`));
    assert.throws(() => trimDescriptionsToDist({ distDir: dir }), /made (a\/index\.html and b\.html|b\.html and a\/index\.html) the same/);
    writeFileSync(join(dir, 'b.html'), page('A different page.'));
    const changed = trimDescriptionsToDist({ distDir: dir });
    assert.deepEqual(changed.map(c => [c.page, c.after]), [['a/index.html', shared]]);
    assert.deepEqual(trimDescriptionsToDist({ distDir: dir }), [], 'a second run changes nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const htmlFiles = directory => readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? htmlFiles(join(directory, entry.name)) : entry.name.endsWith('.html') ? [join(directory, entry.name)] : []);
// Reads the head up to the first '</head>', as trimPageDescription does: the build writes no '</head>' inside a comment
// or script, and markup that does is out of scope for this check.
const meta = (html, attr, key) => { const m = new RegExp(`<meta ${attr}="${key}" content="([^"]*)">`).exec(html.split('</head>')[0]); return m ? fragmentText(m[1]) : null; };

test('every built page that has a description: at most 160 characters, no two the same (404.html has none by design; at least 60 pages and the nine audited pages must have one); on eight audited pages og:description equals the committed description; on the ninth (built from the EXP 007 results) it is longer than 160 characters and contains the shortened description (less its closing "…")', { timeout: 600_000 }, () => {
  const root = builtCopy();
  const dist = join(root, 'dist');
  const seen = new Map();
  for (const file of htmlFiles(dist)) {
    const label = relative(dist, file).split(sep).join('/');
    const description = meta(readFileSync(file, 'utf8'), 'name', 'description');
    // Deliberate skip: site-chrome addOpenGraph builds og:description from the title, or a fixed 404 sentence, for a page with no description.
    if (description === null) continue;
    assert(description.length > 0 && description.length <= DESCRIPTION_LIMIT, `${label}: ${description.length} characters: ${description}`);
    assert(!seen.has(description), `${label} and ${seen.get(description)} have the same description`);
    seen.set(description, label);
  }
  assert(seen.size >= 60, `only ${seen.size} built pages have a description`);
  // The nine pages the audit named: each committed description is over the limit, and the built one is its shortening.
  // which-rules-need-a-model's built head comes from the EXP 007 results at build time, so only its length is compared.
  for (const p of ['horizon/factory-intelligence.html', 'journal/failover-pre-registration.html', 'journal/latent-handoff-pre-registration.html', 'journal/mongodb-home-ground-pre-registration.html', 'journal/review-frontier-results.html', 'journal/router-arm-fresh-results.html', 'journal/router-arm-results.html', 'journal/where-a-model-reviewer-earns-its-keep.html', 'journal/which-rules-need-a-model.html']) {
    const html = readFileSync(join(dist, p), 'utf8');
    const d = meta(html, 'name', 'description');
    const committed = meta(readFileSync(join(root, 'site', p), 'utf8'), 'name', 'description');
    assert(d && seen.get(d) === p, p);
    assert(committed.length > DESCRIPTION_LIMIT, `${p}: the committed description is ${committed.length} characters`);
    if (p !== 'journal/which-rules-need-a-model.html') assert.equal(d, trimDescription(committed), p);
    // The shared-link preview: on eight pages og:description equals the committed description; on the ninth only its
    // length and that it contains the shortened description (less its closing "…") are checked.
    const og = meta(html, 'property', 'og:description');
    assert(og.length > DESCRIPTION_LIMIT && og.includes(d.replace(/\u2026$/, '')), `${p}: og:description is longer than 160 characters and contains the shortened description (less its closing "…")`);
    if (p !== 'journal/which-rules-need-a-model.html') assert.equal(og, committed, `${p}: og:description is the committed description`);
  }
});
