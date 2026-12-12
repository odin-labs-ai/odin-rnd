// Pure-function tests plus stub-fetch end-to-end tests of runSmoke() itself: the live network path is exercised
// by hand (node scripts/launch-smoke.mjs), but runSmoke()'s own control flow is deterministic and must be
// covered by the regular suite, not left to a live run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ENTRY_PAGES, MIN_EXPECTED_CHECKS, DEFAULT_BASE, isSameSite, attr, extractLinks, metaTags, invalidBaseUrlReason, runSmoke } from './launch-smoke.mjs';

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

test('invalidBaseUrlReason allows only DEFAULT_BASE\'s own origin, refusing every other host by construction - not by naming each one', () => {
  assert.equal(invalidBaseUrlReason(DEFAULT_BASE), null);
  for (const bad of [
    'https://example.com/',
    // The spellings a denylist of "special-use" hosts would have to name one by one, and can always miss one of:
    'http://169.254.169.254/', 'http://127.0.0.1/', 'http://localhost/', 'http://10.1.2.3/',
    'http://[::ffff:127.0.0.1]/', 'http://[::ffff:169.254.169.254]/', 'http://[::ffff:10.0.0.1]/', // IPv4-mapped IPv6
    'http://localhost./', 'http://x.localhost/', // trailing-dot root label, *.localhost subdomain
    'not a url', 'ftp://example.com/', 'javascript:alert(1)',
    'blob:https://odin-labs-ai.github.io/x', // origin-equal (it wraps an https URL on the right host) but not itself https:
  ]) assert.ok(invalidBaseUrlReason(bad), `${bad} should be refused`);
});

// --- runSmoke() itself, against a stub fetch (no live network) ---

const FULL_PAGE = (title = 'T', extraLinks = '') => `<!doctype html><html><head><title>${title}</title>
<meta name="description" content="d"><meta property="og:title" content="og"><meta property="og:image" content="${DEFAULT_BASE}assets/og.png"><meta name="twitter:card" content="summary_large_image">
</head><body>${extraLinks}</body></html>`;

/** Runs `runSmoke` against an in-memory stub instead of the network. `handler(url)` returns `{status, body,
 * location?}` for one hop, matching the real `redirect: 'manual'` shape fetchStatus actually asks for: a 3xx
 * status with `location` set makes fetchStatus call the stub again for that next hop (exactly like a real
 * server's redirect, not an auto-followed one), and any other status is the final answer. `location` is handed
 * through exactly as given - raw, unresolved - the same way a real header value would be, so a value that is
 * not itself a parseable URL reaches fetchStatus's own handling rather than being resolved away here. Returns
 * null for a network error. Restores the real fetch afterward even on throw, and records every URL actually
 * requested (including repeats, and never an off-site one fetchStatus refused to connect to) in `calls`, in order. */
async function withStubFetch(handler, run) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const r = handler(String(url));
    if (!r) throw new Error('stub: network error');
    return {
      status: r.status,
      headers: { get: (name) => (name.toLowerCase() === 'location' ? (r.location ?? null) : null) },
      text: async () => r.body ?? '',
    };
  };
  try { return { result: await run(), calls }; } finally { globalThis.fetch = real; }
}

test('runSmoke: a clean site with enough same-site links/images passes with no problems', async () => {
  const linksHtml = ENTRY_PAGES.slice(1).map(p => `<a href="${p}">x</a>`).join('') + Array.from({ length: 20 }, (_, i) => `<img src="a${i}.png">`).join('');
  const { result: problems } = await withStubFetch(
    (url) => ({ status: 200, body: FULL_PAGE('T', url.endsWith(DEFAULT_BASE) ? linksHtml : '') }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  assert.deepEqual(problems, []);
});

test('runSmoke: refuses a base whose origin is not DEFAULT_BASE\'s before making any request', async () => {
  for (const bad of ['http://169.254.169.254/', 'blob:https://odin-labs-ai.github.io/x']) {
    const { result: problems, calls } = await withStubFetch(
      () => ({ status: 200, body: FULL_PAGE() }),
      () => runSmoke(bad, () => {}),
    );
    assert.equal(calls.length, 0, `no request is made for a refused base (${bad})`);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /is not .* - refused/);
  }
});

test('runSmoke: each entry page is fetched at most once in total, even though its own card check reads the same HTML (no redundant re-fetch of the page it already has)', async () => {
  const { calls } = await withStubFetch(() => ({ status: 200, body: FULL_PAGE() }), () => runSmoke(DEFAULT_BASE, () => {}));
  for (const entry of ENTRY_PAGES) {
    const url = DEFAULT_BASE + entry;
    assert.equal(calls.filter(u => u === url).length, 1, `${url} fetched ${calls.filter(u => u === url).length} times, want 1`);
  }

  // A base carrying a fragment or query must still resolve each entry to its own page: appending the entry
  // string after "#top" or "?utm_source=x" would glue it onto the fragment/query instead of the path, so every
  // entry but home would silently re-fetch the home page instead of its own.
  for (const suffix of ['#top', '?utm_source=x']) {
    const { calls: calls2 } = await withStubFetch(() => ({ status: 200, body: FULL_PAGE() }), () => runSmoke(DEFAULT_BASE + suffix, () => {}));
    for (const entry of ENTRY_PAGES.slice(1)) {
      const url = DEFAULT_BASE + entry;
      assert.equal(calls2.filter(u => u === url).length, 1, `base ${DEFAULT_BASE + suffix}: ${url} fetched ${calls2.filter(u => u === url).length} times, want 1`);
    }
  }
});

test('runSmoke: a broken OG card on an otherwise-200 page is reported by that page\'s own URL, not any page\'s', async () => {
  const noCard = `<!doctype html><title>T</title><meta name="description" content="d">`; // no og:title/og:image/twitter:card
  const labsUrl = DEFAULT_BASE + 'labs/';
  const { result: problems } = await withStubFetch(
    (url) => ({ status: 200, body: url === labsUrl ? noCard : FULL_PAGE() }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  assert.ok(problems.some(p => p.startsWith(labsUrl) && p.includes('missing og:title')), 'missing og:title is reported, naming labs/');
  assert.ok(problems.some(p => p.startsWith(labsUrl) && p.includes('missing og:image')), 'missing og:image is reported, naming labs/');
  assert.ok(problems.some(p => p.startsWith(labsUrl) && p.includes('missing twitter:card')), 'missing twitter:card is reported, naming labs/');
});

test('runSmoke: zero same-site links/images found is itself reported, even with 20+ off-site images present', async () => {
  const offSiteOnly = Array.from({ length: 25 }, (_, i) => `<img src="https://cdn.other.example/a${i}.png">`).join('');
  const { result: problems } = await withStubFetch(
    () => ({ status: 200, body: FULL_PAGE('T', offSiteOnly) }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  assert.ok(problems.some(p => p.includes('may be broken')), 'a suspiciously-low same-site count is flagged even though off-site images were found');
  assert.ok(problems.some(p => p.includes(String(MIN_EXPECTED_CHECKS))), 'the floor itself is named in the message');
});

test('runSmoke: 20 fragment variants of one URL do not satisfy the same-site floor on their own', async () => {
  const html = Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<a href="x#frag${i}">x</a>`).join('');
  const { result: problems } = await withStubFetch(
    (url) => ({ status: 200, body: url === DEFAULT_BASE ? html : '' }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  assert.ok(problems.some(p => p.includes('may be broken')), 'fragment variants of one URL do not inflate the same-site floor\n' + problems.join('\n'));
});

test('runSmoke: a same-site link that redirects off-site is reported, and the off-site target is never requested', async () => {
  const html = `<a href="redirecting">x</a>` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { result: problems, calls } = await withStubFetch((url) => {
    if (url.endsWith('redirecting')) return { status: 302, location: 'https://evil.example/landed' };
    return { status: 200, body: FULL_PAGE('T', url === DEFAULT_BASE ? html : '') };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.ok(problems.some(p => p.includes('redirects off-site')), problems.join('\n'));
  assert.ok(!calls.some(u => u === 'https://evil.example/landed'), 'the off-site redirect target is never requested\n' + calls.join('\n'));
});

test('runSmoke: a same-site link redirected to a different same-site page is reported, but a trailing-slash-only redirect is not', async () => {
  const html = `<a href="moved">x</a><a href="onlyslash">x</a>` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { result: problems } = await withStubFetch((url) => {
    if (url.endsWith('moved')) return { status: 302, location: DEFAULT_BASE + 'elsewhere' };
    if (url.endsWith('onlyslash')) return { status: 302, location: DEFAULT_BASE + 'onlyslash/' };
    return { status: 200, body: FULL_PAGE('T', url === DEFAULT_BASE ? html : '') };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.ok(problems.some(p => p.includes('moved') && p.includes('different page on the same site')), problems.join('\n'));
  assert.ok(!problems.some(p => p.includes('onlyslash')), 'a trailing-slash-only redirect is not reported\n' + problems.join('\n'));
});

test('runSmoke: a same-site redirect to the same path with a different query string is reported, not treated as the same page', async () => {
  const html = `<a href="moved">x</a>` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { result: problems } = await withStubFetch((url) => {
    if (url.endsWith('moved')) return { status: 302, location: DEFAULT_BASE + 'moved?error=1' };
    return { status: 200, body: FULL_PAGE('T', url === DEFAULT_BASE ? html : '') };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.ok(problems.some(p => p.includes('moved') && p.includes('different page on the same site')), problems.join('\n'));
});

test('runSmoke: a same-site link redirecting to an unparseable Location is reported, not left to throw', async () => {
  const html = `<a href="weird">x</a>` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { result: problems } = await withStubFetch((url) => {
    if (url.endsWith('weird')) return { status: 302, location: 'http://[' };
    return { status: 200, body: FULL_PAGE('T', url === DEFAULT_BASE ? html : '') };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.ok(problems.some(p => p.includes(DEFAULT_BASE + 'weird') && p.includes('bad redirect target')), problems.join('\n'));
});

test('runSmoke: a base with no trailing slash sends some entries outside its own site, reported as such rather than as a redirect', async () => {
  const base = 'https://odin-labs-ai.github.io/odin-rnd'; // no trailing slash
  const wrongLabsUrl = 'https://odin-labs-ai.github.io/labs/';
  const { result: problems, calls } = await withStubFetch(
    () => ({ status: 200, body: FULL_PAGE() }),
    () => runSmoke(base, () => {}),
  );
  assert.ok(problems.some(p => p.startsWith(wrongLabsUrl) && p.includes('outside the base\'s site')), problems.join('\n'));
  assert.ok(!problems.some(p => p.startsWith(wrongLabsUrl) && p.includes('redirects off-site')), 'not mislabeled as a redirect\n' + problems.join('\n'));
  assert.ok(!calls.some(u => u === wrongLabsUrl), 'the outside-site URL is never requested\n' + calls.join('\n'));
});

test('runSmoke: an entry page itself redirected off-site is reported, not treated as a clean 200', async () => {
  const { result: problems, calls } = await withStubFetch((url) => {
    if (url === DEFAULT_BASE + 'labs/') return { status: 302, location: 'https://evil.example/landed' };
    return { status: 200, body: FULL_PAGE() };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.ok(problems.some(p => p.includes(DEFAULT_BASE + 'labs/') && p.includes('redirects off-site')), problems.join('\n'));
  assert.ok(!calls.some(u => u === 'https://evil.example/landed'), 'the off-site redirect target is never requested\n' + calls.join('\n'));
});

test('runSmoke: an og:image redirected off-site is reported, not treated as a clean 200', async () => {
  const { result: problems } = await withStubFetch((url) => {
    if (url === `${DEFAULT_BASE}assets/og.png`) return { status: 302, location: 'https://evil.example/card.png' };
    return { status: 200, body: FULL_PAGE() };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.ok(problems.some(p => p.includes('og:image') && p.includes('redirects off-site')), problems.join('\n'));
});

test('runSmoke: an off-site image is never requested, including one at a private/link-local-looking address', async () => {
  const privateImg = 'http://169.254.169.254/evil.png';
  const otherImg = 'https://cdn.other.example/a.png';
  const html = `<img src="${privateImg}"><img src="${otherImg}">` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { calls } = await withStubFetch(
    (url) => ({ status: 200, body: url === DEFAULT_BASE ? html : FULL_PAGE() }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  assert.ok(!calls.includes(privateImg), 'a private/link-local-looking image src is never requested\n' + calls.join('\n'));
  assert.ok(!calls.includes(otherImg), 'an off-site image src is never requested\n' + calls.join('\n'));
});

test('runSmoke: an off-site og:image is never requested', async () => {
  const offSiteCardPage = `<!doctype html><title>T</title><meta name="description" content="d"><meta property="og:title" content="og"><meta property="og:image" content="http://169.254.169.254/card.png"><meta name="twitter:card" content="summary_large_image">`;
  const { calls } = await withStubFetch(
    (url) => ({ status: 200, body: url === DEFAULT_BASE ? offSiteCardPage : FULL_PAGE() }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  assert.ok(!calls.includes('http://169.254.169.254/card.png'), 'an off-site og:image is never requested\n' + calls.join('\n'));
});

test('runSmoke: a dead entry page is reported by its own URL and does not stop the rest of the run', async () => {
  const enough = Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { result: problems } = await withStubFetch((url) => (url === DEFAULT_BASE + 'labs/' ? { status: 404 } : { status: 200, body: FULL_PAGE('T', enough) }), () => runSmoke(DEFAULT_BASE, () => {}));
  assert.ok(problems.some(p => p.startsWith(DEFAULT_BASE + 'labs/')), problems.join('\n'));
});

test('runSmoke: a URL linked from two different entry pages is fetched once, not once per linking page', async () => {
  const shared = `<a href="${DEFAULT_BASE}shared">x</a>` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { calls } = await withStubFetch((url) => {
    if (url.endsWith('/shared')) return { status: 200, body: 'ok' };
    return { status: 200, body: FULL_PAGE('T', shared) };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.equal(calls.filter(u => u.endsWith('/shared')).length, 1, `shared URL fetched ${calls.filter(u => u.endsWith('/shared')).length} times`);
});
