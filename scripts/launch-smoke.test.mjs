// Pure-function tests plus stub-fetch end-to-end tests of runSmoke() itself: the live network path is exercised
// by hand (node scripts/launch-smoke.mjs), but runSmoke()'s own control flow - including the two false-pass
// paths a review found - is deterministic and must be covered by the regular suite, not left to a live run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ENTRY_PAGES, MIN_EXPECTED_CHECKS, DEFAULT_BASE, isSameSite, attr, extractLinks, metaTags, runSmoke } from './launch-smoke.mjs';

test('isSameSite requires the same origin AND a real path-segment boundary, not a raw string prefix', () => {
  const base = 'https://odin-labs-ai.github.io/odin-rnd/';
  assert.ok(isSameSite('https://odin-labs-ai.github.io/odin-rnd/labs/', base));
  assert.ok(isSameSite('https://odin-labs-ai.github.io/odin-rnd/', base), 'the base page itself');
  // The exact bug a raw startsWith(origin) check has: a sibling path under the same org Pages host whose name
  // merely starts with the same characters is not "the same site".
  assert.ok(!isSameSite('https://odin-labs-ai.github.io/odin-rnd-other/x', base), 'a sibling path is not the same site');
  assert.ok(!isSameSite('https://evil.example/odin-rnd/x', base), 'a different origin is not the same site');
  assert.ok(!isSameSite('not a url', base));
});

test('attr reads a value in any of the three HTML quoting forms, and any attribute order', () => {
  assert.equal(attr('<a href="labs/">', 'href'), 'labs/');
  assert.equal(attr("<a href='labs/'>", 'href'), 'labs/');
  assert.equal(attr('<a href=labs/>', 'href'), 'labs/');
  assert.equal(attr('<meta content="desc" name="description">', 'name'), 'description');
  assert.equal(attr('<meta content="desc" name="description">', 'content'), 'desc');
  assert.equal(attr('<a class="x">', 'href'), null);
});

test('extractLinks resolves relative hrefs/srcs against the page URL (including ../), in any quoting form, and skips non-navigable ones', () => {
  const html = `<a href="../labs/">Labs</a><a href='../experiments/'>Exp</a><a href=../journal/>Journal</a><a href="#top">Top</a><a href="mailto:a@b.co">Mail</a><a href="javascript:void(0)">JS</a><img src="assets/og.png">`;
  const { links, images } = extractLinks(html, 'https://odin-labs-ai.github.io/odin-rnd/experiments/');
  assert.deepEqual(links, [
    'https://odin-labs-ai.github.io/odin-rnd/labs/',
    'https://odin-labs-ai.github.io/odin-rnd/experiments/',
    'https://odin-labs-ai.github.io/odin-rnd/journal/',
  ]);
  assert.deepEqual(images, ['https://odin-labs-ai.github.io/odin-rnd/experiments/assets/og.png']);
});

test('extractLinks allowlists http(s) only - every other scheme is skipped, not individually denylisted', () => {
  const html = ['https://example.com/ok', 'data:text/html,<p>x</p>', 'vbscript:msgbox', 'ftp://example.com/f', 'file:///etc/passwd']
    .map(href => `<a href="${href}">x</a>`).join('');
  const { links } = extractLinks(html, 'https://odin-labs-ai.github.io/odin-rnd/');
  assert.deepEqual(links, ['https://example.com/ok']);
});

test('extractLinks drops an href it cannot resolve to a URL, without throwing', () => {
  const html = `<a href="https://[not-a-valid-host">bad</a><a href="labs/">Labs</a>`;
  const { links } = extractLinks(html, 'https://odin-labs-ai.github.io/odin-rnd/');
  assert.deepEqual(links, ['https://odin-labs-ai.github.io/odin-rnd/labs/']);
});

test('metaTags reads each tag independently regardless of attribute order or quoting, and returns null for any that is missing', () => {
  const full = `<title>Odin R&D</title><meta content="desc" name="description"><meta property='og:title' content='og t'><meta property="og:image" content="https://x/og.png"><meta name=twitter:card content=summary_large_image>`;
  assert.deepEqual(metaTags(full), { title: 'Odin R&D', description: 'desc', ogTitle: 'og t', ogImage: 'https://x/og.png', twitterCard: 'summary_large_image' });
  assert.deepEqual(metaTags('<title>Only title</title>'), { title: 'Only title', description: null, ogTitle: null, ogImage: null, twitterCard: null });
});

test('the entry page list has no duplicates and every path is root-relative', () => {
  assert.equal(new Set(ENTRY_PAGES).size, ENTRY_PAGES.length);
  for (const p of ENTRY_PAGES) assert.ok(p === '' || (p.endsWith('/') && !p.startsWith('/')), p);
});

// --- runSmoke() itself, against a stub fetch (no live network; same technique as the review's own verification) ---

const FULL_PAGE = (title = 'T', extraLinks = '') => `<!doctype html><html><head><title>${title}</title>
<meta name="description" content="d"><meta property="og:title" content="og"><meta property="og:image" content="${DEFAULT_BASE}assets/og.png"><meta name="twitter:card" content="summary_large_image">
</head><body>${extraLinks}</body></html>`;

/** Runs `runSmoke` against an in-memory stub instead of the network. `handler(url)` returns
 * `{status, body}` or throws/returns null for a network error. Restores the real fetch afterward even on throw. */
async function withStubFetch(handler, run) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const r = handler(String(url));
    if (!r) throw new Error('stub: network error');
    return { status: r.status, ok: r.status >= 200 && r.status < 300, url: r.finalUrl ?? String(url), text: async () => r.body ?? '' };
  };
  try { return await run(); } finally { globalThis.fetch = real; }
}

test('runSmoke: a clean site with enough same-site links/images passes with no problems', async () => {
  const linksHtml = ENTRY_PAGES.slice(1).map(p => `<a href="${p}">x</a>`).join('') + Array.from({ length: 20 }, (_, i) => `<img src="a${i}.png">`).join('');
  const problems = await withStubFetch(
    (url) => ({ status: 200, body: FULL_PAGE('T', url.endsWith(DEFAULT_BASE) ? linksHtml : '') }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  assert.deepEqual(problems, []);
});

test('runSmoke: false-pass A (closed) - a broken OG card on an otherwise-200 page is reported, not silently skipped', async () => {
  const noCard = `<!doctype html><title>T</title><meta name="description" content="d">`; // no og:title/og:image/twitter:card
  const problems = await withStubFetch(
    () => ({ status: 200, body: noCard }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  assert.ok(problems.some(p => p.includes('missing og:title')), 'missing og:title is reported');
  assert.ok(problems.some(p => p.includes('missing og:image')), 'missing og:image is reported');
  assert.ok(problems.some(p => p.includes('missing twitter:card')), 'missing twitter:card is reported');
});

test('runSmoke: false-pass B (closed) - zero same-site links/images found is itself reported, not a silent PASS', async () => {
  const problems = await withStubFetch(
    () => ({ status: 200, body: FULL_PAGE() }), // every page loads fine, carries a full card, but links to nothing
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  assert.ok(problems.some(p => p.includes('may be broken')), 'a suspiciously-low same-site link/image count is flagged');
  assert.ok(problems.some(p => p.includes(String(MIN_EXPECTED_CHECKS))), 'the floor itself is named in the message');
});

test('runSmoke: a same-site link that redirects off-site is reported even though the final page answers 200', async () => {
  const html = `<a href="redirecting">x</a>` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const problems = await withStubFetch((url) => {
    if (url.endsWith('redirecting')) return { status: 200, body: 'ok', finalUrl: 'https://evil.example/landed' };
    return { status: 200, body: FULL_PAGE('T', url === DEFAULT_BASE ? html : '') };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.ok(problems.some(p => p.includes('redirects off-site')), problems.join('\n'));
});

test('runSmoke: a dead entry page is reported by its own URL and does not stop the rest of the run', async () => {
  const enough = Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const problems = await withStubFetch((url) => (url === DEFAULT_BASE + 'labs/' ? { status: 404 } : { status: 200, body: FULL_PAGE('T', enough) }), () => runSmoke(DEFAULT_BASE, () => {}));
  assert.ok(problems.some(p => p.startsWith(DEFAULT_BASE + 'labs/')), problems.join('\n'));
});

test('runSmoke: the same URL linked from two different entry pages is only fetched once', async () => {
  const calls = [];
  const shared = `<a href="${DEFAULT_BASE}shared">x</a>` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  await withStubFetch((url) => {
    calls.push(url);
    if (url.endsWith('/shared')) return { status: 200, body: 'ok' };
    return { status: 200, body: FULL_PAGE('T', shared) };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.equal(calls.filter(u => u.endsWith('/shared')).length, 1, `shared URL fetched once, not once per linking page (${calls.filter(u => u.endsWith('/shared')).length} times)`);
});
