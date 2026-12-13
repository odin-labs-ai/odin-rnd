// Pure-function tests plus stub-fetch end-to-end tests of runSmoke() itself: the live network path is exercised
// by hand (node scripts/launch-smoke.mjs), but runSmoke()'s own control flow is deterministic and must be
// covered by the regular suite, not left to a live run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ENTRY_PAGES, MIN_EXPECTED_CHECKS, DEFAULT_BASE, isSameSite, attr, extractLinks, srcsetUrls, metaTags, invalidBaseUrlReason, runSmoke } from './launch-smoke.mjs';
import { researchOrigin } from './research-domain.mjs';

test('the default base is the address the site build publishes under, not the old Pages project URL', () => {
  assert.equal(DEFAULT_BASE, researchOrigin);
});

test('isSameSite requires the same origin AND a real path-segment boundary, not a raw string prefix', () => {
  const section = 'https://research.odin-labs.ai/labs/';
  assert.ok(isSameSite('https://research.odin-labs.ai/labs/failover/', section));
  assert.ok(isSameSite('https://research.odin-labs.ai/labs/', section), 'the base page itself');
  // The exact bug a raw startsWith(base) check has: a sibling path whose name merely starts with the same
  // characters is not "the same site".
  assert.ok(!isSameSite('https://research.odin-labs.ai/labs-other/x', section), 'a sibling path is not the same site');
  assert.ok(!isSameSite('https://evil.example/labs/x', section), 'a different origin is not the same site');
  assert.ok(!isSameSite('not a url', section));
  // The default root base: every path on the research host, and nothing on any other host.
  assert.ok(isSameSite('https://research.odin-labs.ai/', DEFAULT_BASE));
  assert.ok(isSameSite('https://research.odin-labs.ai/journal/2026-12-01/', DEFAULT_BASE));
  assert.ok(!isSameSite('https://odin-labs-ai.github.io/odin-rnd/', DEFAULT_BASE), 'the old Pages project URL is another site');
  assert.ok(!isSameSite('https://research.odin-labs.ai.evil.example/', DEFAULT_BASE));
  assert.ok(!isSameSite('http://research.odin-labs.ai/', DEFAULT_BASE), 'plain http is another origin');
});

test('attr reads a value in any of the three HTML quoting forms, and any attribute order', () => {
  assert.equal(attr('<a href="labs/">', 'href'), 'labs/');
  assert.equal(attr("<a href='labs/'>", 'href'), 'labs/');
  assert.equal(attr('<a href=labs/>', 'href'), 'labs/');
  assert.equal(attr('<meta content="desc" name="description">', 'name'), 'description');
  assert.equal(attr('<meta content="desc" name="description">', 'content'), 'desc');
  assert.equal(attr('<a class="x">', 'href'), null);
  assert.equal(attr('<A HREF="labs/">', 'href'), 'labs/', 'attribute names are case-insensitive');
  assert.equal(attr('<img/src="a.png">', 'src'), 'a.png');
  assert.equal(attr('<a class="x"href="labs/">', 'href'), 'labs/', 'no space after a quoted value');
  assert.equal(attr('<a href="first" href="second">', 'href'), 'first', 'a repeated attribute: the first one wins, as in a browser');
});

test('attr compares whole attribute names: a longer name ending in the same letters, or text inside another value, is not the attribute', () => {
  // The value a browser actually follows is the real href/src/content, wherever the look-alike sits.
  assert.equal(attr('<a data-href="healthy" href="broken">', 'href'), 'broken');
  assert.equal(attr('<img data-src="healthy.png" src="broken.png">', 'src'), 'broken.png');
  assert.equal(attr('<meta property="og:title" data-content="preview">', 'content'), null, 'data-content is not content');
  assert.equal(attr('<a title="x href=healthy" href="broken">', 'href'), 'broken', 'text inside a quoted value is not an attribute');
  assert.equal(attr("<a title='x href=healthy' href=broken>", 'href'), 'broken');
  assert.equal(attr('<a data-href="healthy">', 'href'), null, 'only a look-alike present: the attribute is absent');
  assert.equal(attr('<meta property="og:title" content>', 'content'), '', 'a valueless attribute is present and empty');
});

test('extractLinks resolves relative hrefs/srcs against the page URL (including ../), in any quoting form, and skips non-navigable ones', () => {
  const html = `<a href="../labs/">Labs</a><a href='../experiments/'>Exp</a><a href=../journal/>Journal</a><a href="#top">Top</a><a href="mailto:a@b.co">Mail</a><a href="javascript:void(0)">JS</a><img src="assets/og.png">`;
  const { links, images } = extractLinks(html, 'https://research.odin-labs.ai/experiments/');
  assert.deepEqual(links, [
    'https://research.odin-labs.ai/labs/',
    'https://research.odin-labs.ai/experiments/',
    'https://research.odin-labs.ai/journal/',
  ]);
  assert.deepEqual(images, ['https://research.odin-labs.ai/experiments/assets/og.png']);
});

test('extractLinks takes the real href/src, not a data-href/data-src placed before it', () => {
  const html = `<a data-href="healthy" href="broken">x</a><img data-src="healthy.png" src="broken.png">`;
  const { links, images } = extractLinks(html, DEFAULT_BASE);
  assert.deepEqual(links, [DEFAULT_BASE + 'broken']);
  assert.deepEqual(images, [DEFAULT_BASE + 'broken.png']);
});

test('extractLinks allowlists http(s) only - every other scheme is skipped, not individually denylisted', () => {
  const html = ['https://example.com/ok', 'data:text/html,<p>x</p>', 'vbscript:msgbox', 'ftp://example.com/f', 'file:///etc/passwd']
    .map(href => `<a href="${href}">x</a>`).join('');
  const { links } = extractLinks(html, DEFAULT_BASE);
  assert.deepEqual(links, ['https://example.com/ok']);
});

test('extractLinks drops an href it cannot resolve to a URL, without throwing', () => {
  const html = `<a href="https://[not-a-valid-host">bad</a><a href="labs/">Labs</a>`;
  const { links } = extractLinks(html, DEFAULT_BASE);
  assert.deepEqual(links, [DEFAULT_BASE + 'labs/']);
});

test('extractLinks reads every srcset candidate of img and source, and source/video src and video poster', () => {
  const html = `<picture><source srcset="hero-640.webp 640w, hero-1280.webp 1280w" type="image/webp"><img src="hero.jpg" srcset="hero-800.jpg 800w, hero.jpg 1920w"></picture>`
    + `<video poster="poster.jpg" src="clip.mp4"><source src="clip.webm" type="video/webm"></video>`;
  const { links, images } = extractLinks(html, DEFAULT_BASE);
  assert.deepEqual(links, []);
  assert.deepEqual(images, ['hero.jpg', 'hero-800.jpg', 'hero.jpg', 'hero-640.webp', 'hero-1280.webp', 'clip.webm', 'clip.mp4', 'poster.jpg'].map(f => DEFAULT_BASE + f));
});

test('srcsetUrls follows the HTML srcset steps: a URL may contain a comma, trailing commas end a candidate, descriptors are skipped', () => {
  assert.deepEqual(srcsetUrls('a-800.webp 800w, a.webp 1920w'), ['a-800.webp', 'a.webp']);
  assert.deepEqual(srcsetUrls('img,v2.png 1x, img,v2@2x.png 2x'), ['img,v2.png', 'img,v2@2x.png'], 'a comma inside a URL is part of it');
  assert.deepEqual(srcsetUrls('one.png, two.png 2x'), ['one.png', 'two.png'], 'a trailing comma ends a candidate with no descriptor');
  assert.deepEqual(srcsetUrls('one.png,two.png 2x'), ['one.png,two.png'], 'with no whitespace after it, the comma is inside the URL, as a browser reads it');
  assert.deepEqual(srcsetUrls('  ,a.png  1x  ,  b.png  '), ['a.png', 'b.png']);
  assert.deepEqual(srcsetUrls('a.png (x, y) 1x, b.png 2x'), ['a.png', 'b.png'], 'a comma inside parenthesised descriptors does not start a candidate');
  assert.deepEqual(srcsetUrls(''), []);
});

test('extractLinks and metaTags read tags in any case, with ">" inside a quoted value, and never inside a comment', () => {
  const { links, images } = extractLinks(`<a title="3 > 2" href="/x/">x</a><A HREF="/y/">y</A><IMG SRC="/i.png" SRCSET="/i-800.png 800w"><VIDEO POSTER="/p.jpg"></VIDEO>`, DEFAULT_BASE);
  assert.deepEqual(links, [DEFAULT_BASE + 'x/', DEFAULT_BASE + 'y/']);
  assert.deepEqual(images, [DEFAULT_BASE + 'i.png', DEFAULT_BASE + 'i-800.png', DEFAULT_BASE + 'p.jpg']);

  const commented = extractLinks(`<!-- <a href="/gone/">old</a> <img src="/gone.png"> --><a href="/kept/">k</a><!----><!--> <a href="/after-empty/">e</a>`, DEFAULT_BASE);
  assert.deepEqual(commented.links, [DEFAULT_BASE + 'kept/', DEFAULT_BASE + 'after-empty/'], 'a commented-out link is not on the page; an empty comment hides nothing');
  assert.deepEqual(commented.images, []);
  assert.deepEqual(extractLinks(`<a href="/kept/">k</a><!-- <a href="/never-closed/">`, DEFAULT_BASE).links, [DEFAULT_BASE + 'kept/'], 'an unterminated comment runs to the end of the document');
  assert.deepEqual(extractLinks(`<a href="/x/>broken`, DEFAULT_BASE).links, [], 'a tag whose quote never closes is not read at all');

  assert.deepEqual(metaTags(`<TITLE>t</TITLE><META NAME="description" CONTENT="d"><Meta Property="og:title" Content="o">`), { title: 't', description: 'd', ogTitle: 'o', ogImage: null, twitterCard: null });
  const hidden = metaTags(`<title>t</title><!-- <meta property="og:image" content="/o.png"> <meta name="twitter:card" content="summary"> -->`);
  assert.equal(hidden.ogImage, null, 'a commented-out og:image is not a card the page has');
  assert.equal(hidden.twitterCard, null);
  assert.equal(metaTags(`<!-- <title>old</title> --><title>new</title>`).title, 'new');
  assert.equal(metaTags(`<meta property="og:title" content="a > b">`).ogTitle, 'a > b');
});

test('metaTags reads each tag independently regardless of attribute order or quoting, and returns null for any that is missing', () => {
  const full = `<title>Odin R&D</title><meta content="desc" name="description"><meta property='og:title' content='og t'><meta property="og:image" content="https://x/og.png"><meta name=twitter:card content=summary_large_image>`;
  assert.deepEqual(metaTags(full), { title: 'Odin R&D', description: 'desc', ogTitle: 'og t', ogImage: 'https://x/og.png', twitterCard: 'summary_large_image' });
  assert.deepEqual(metaTags('<title>Only title</title>'), { title: 'Only title', description: null, ogTitle: null, ogImage: null, twitterCard: null });
});

test('metaTags does not take a data-content attribute as the tag\'s content', () => {
  const html = `<meta property="og:title" data-content="preview"><meta data-name="og:image" name="description" data-content="x" content="real">`;
  const meta = metaTags(html);
  assert.equal(meta.ogTitle, null, 'og:title with only data-content has no content');
  assert.equal(meta.description, 'real');
  assert.equal(meta.ogImage, null, 'data-name is not name');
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
    'blob:https://research.odin-labs.ai/x', // origin-equal (it wraps an https URL on the right host) but not itself https:
    'http://research.odin-labs.ai/', // the right host over plain http
    'https://odin-labs-ai.github.io/odin-rnd/', // the old Pages project URL: it only redirects here now
  ]) assert.ok(invalidBaseUrlReason(bad), `${bad} should be refused`);
  assert.match(invalidBaseUrlReason('https://odin-labs-ai.github.io/odin-rnd/'), /https:\/\/research\.odin-labs\.ai - refused/, 'the refusal names the origin it wants');
});

// --- runSmoke() itself, against a stub fetch (no live network) ---

const FULL_PAGE = (title = 'T', extraLinks = '') => `<!doctype html><html><head><title>${title}</title>
<meta name="description" content="d"><meta property="og:title" content="og"><meta property="og:image" content="${DEFAULT_BASE}assets/og.png"><meta name="twitter:card" content="summary_large_image">
</head><body>${extraLinks}</body></html>`;

/** Runs `runSmoke` against an in-memory stub instead of the network. `handler(url)` returns `{status, body,
 * location?}` for one hop. The stub honours the request's `redirect` option the way real fetch() does: with
 * `redirect: 'manual'` (what fetchStatus asks for) a 3xx with `location` is handed back as-is, so fetchStatus
 * calls the stub again for that next hop itself, and `location` is passed through raw and unresolved, the same
 * way a real header value would be, so a value that is not a parseable URL reaches fetchStatus's own handling.
 * With any other `redirect` mode (including none, fetch()'s default 'follow') the stub follows the redirect on
 * its own and records every hop it connects to, exactly as real fetch() would - so a test asserting that an
 * off-site hop is never requested goes red if fetchStatus stops asking for manual redirects. Returns null for a
 * network error. Restores the real fetch afterward even on throw, and records every URL actually requested
 * (including repeats) in `calls`, in order, and every response whose unread body was dropped (body.cancel()) in
 * `dropped`. */
async function withStubFetch(handler, run) {
  const real = globalThis.fetch;
  const calls = [];
  const dropped = [];
  const respond = (r, url) => ({
    status: r.status,
    body: { cancel: async () => { dropped.push(url); } },
    headers: { get: (name) => (name.toLowerCase() === 'location' ? (r.location ?? null) : null) },
    // `bodyError` makes reading the body fail after the headers, as a dropped connection does.
    text: async () => { if (r.bodyError) throw new TypeError(r.bodyError); return r.body ?? ''; },
  });
  globalThis.fetch = async (url, options = {}) => {
    let current = String(url);
    for (let hop = 0; hop < 20; hop++) {
      calls.push(current);
      const r = handler(current);
      if (!r) throw new Error('stub: network error');
      const isRedirect = r.status >= 300 && r.status < 400 && r.location != null;
      if (!isRedirect || options.redirect === 'manual') return respond(r, current);
      current = new URL(r.location, current).href; // follow, as fetch() does by default
    }
    throw new Error('stub: too many redirects');
  };
  try { return { result: await run(), calls, dropped }; } finally { globalThis.fetch = real; }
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
  for (const bad of ['http://169.254.169.254/', 'blob:https://research.odin-labs.ai/x', 'https://odin-labs-ai.github.io/odin-rnd/']) {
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
  const base = 'https://research.odin-labs.ai/labs'; // a section base with no trailing slash
  const outsideUrl = 'https://research.odin-labs.ai/experiments/'; // "experiments/" resolves beside "labs", not under it
  const { result: problems, calls } = await withStubFetch(
    () => ({ status: 200, body: FULL_PAGE() }),
    () => runSmoke(base, () => {}),
  );
  assert.ok(problems.some(p => p.startsWith(outsideUrl) && p.includes('outside the base\'s site')), problems.join('\n'));
  assert.ok(!problems.some(p => p.startsWith(outsideUrl) && p.includes('redirects off-site')), 'not mislabeled as a redirect\n' + problems.join('\n'));
  assert.ok(!calls.some(u => u === outsideUrl), 'the outside-site URL is never requested\n' + calls.join('\n'));
});

test('runSmoke: after an accepted slash-removing redirect, the page\'s links and card resolve from where it was served, as a browser resolves them', async () => {
  const asked = DEFAULT_BASE + 'labs/';
  const served = DEFAULT_BASE + 'labs';
  const enough = Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="${DEFAULT_BASE}a${i}.png">`).join('');
  const labsBody = `<!doctype html><title>T</title><meta name="description" content="d"><meta property="og:title" content="og"><meta property="og:image" content="card.png"><meta name="twitter:card" content="summary_large_image"><a href="report">r</a>`;
  const { result: problems, calls } = await withStubFetch((url) => {
    if (url === asked) return { status: 301, location: '/labs' };
    if (url === served) return { status: 200, body: labsBody };
    // Served from ".../labs", "report" and "card.png" resolve at the site root, where they do not exist. Beside
    // the asked-for ".../labs/" they would exist - a check resolving from there would wrongly pass.
    if (url === DEFAULT_BASE + 'report' || url === DEFAULT_BASE + 'card.png') return { status: 404 };
    if (url === asked + 'report' || url === asked + 'card.png') return { status: 200, body: 'ok' };
    return { status: 200, body: FULL_PAGE('T', enough) };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.ok(!problems.some(p => p.includes('different page on the same site')), 'the slash-only redirect itself is accepted\n' + problems.join('\n'));
  assert.ok(problems.some(p => p === `${asked}: linked/embedded ${DEFAULT_BASE}report: HTTP 404`), 'the broken link a visitor would hit is reported\n' + problems.join('\n'));
  assert.ok(problems.some(p => p === `${asked}: og:image ${DEFAULT_BASE}card.png: HTTP 404`), 'the broken card image a crawler would load is reported\n' + problems.join('\n'));
  assert.ok(!calls.some(u => u === asked + 'report' || u === asked + 'card.png'), 'nothing is resolved from the URL the page was not served from\n' + calls.join('\n'));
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

test('runSmoke: a broken srcset candidate, video poster or video source is reported, though the img src itself loads', async () => {
  const enough = Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const home = `<img src="hero.webp" srcset="hero-800.webp 800w, hero.webp 1920w"><video poster="poster.jpg"><source src="clip.webm"></video>` + enough;
  const broken = new Set(['hero-800.webp', 'poster.jpg', 'clip.webm'].map(f => DEFAULT_BASE + f));
  const { result: problems } = await withStubFetch((url) => {
    if (broken.has(url)) return { status: 404 };
    return { status: 200, body: url === DEFAULT_BASE ? FULL_PAGE('T', home) : FULL_PAGE() };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  for (const u of broken) assert.ok(problems.includes(`${DEFAULT_BASE}: linked/embedded ${u}: HTTP 404`), `${u} is reported\n` + problems.join('\n'));
  assert.ok(!problems.some(p => p.includes(`${DEFAULT_BASE}hero.webp:`)), 'the working src is not reported\n' + problems.join('\n'));
});

test('runSmoke: an off-site srcset candidate, video poster or video source is never requested', async () => {
  const off = ['http://169.254.169.254/s.webp', 'https://cdn.other.example/p.jpg', 'https://cdn.other.example/v.webm'];
  const html = `<img src="a.png" srcset="${off[0]} 800w"><video poster="${off[1]}"><source src="${off[2]}"></video>` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { calls } = await withStubFetch(
    (url) => ({ status: 200, body: url === DEFAULT_BASE ? FULL_PAGE('T', html) : FULL_PAGE() }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  for (const u of off) assert.ok(!calls.includes(u), `${u} is never requested\n` + calls.join('\n'));
});

test('runSmoke: an entry page whose body fails after the headers is reported by its URL, and the run still checks every other page', async () => {
  const enough = Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { result: problems, calls } = await withStubFetch(
    (url) => (url === DEFAULT_BASE ? { status: 200, bodyError: 'terminated' } : { status: 200, body: FULL_PAGE('T', enough) }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  assert.ok(problems.some(p => p.startsWith(`${DEFAULT_BASE}: body read failed`) && p.includes('terminated')), problems.join('\n'));
  for (const entry of ENTRY_PAGES.slice(1)) assert.ok(calls.includes(DEFAULT_BASE + entry), `${entry} is still checked\n` + calls.join('\n'));
  assert.ok(calls.includes(DEFAULT_BASE + 'labs/a0.png'), 'the other pages\' own links are still checked');
});

test('runSmoke: the unread body of a linked/embedded response and of an og:image is dropped; an entry page body is read, not dropped', async () => {
  const html = `<a href="page/">p</a><video><source src="clip.webm"></video>` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { dropped } = await withStubFetch(
    (url) => ({ status: 200, body: url === DEFAULT_BASE ? FULL_PAGE('T', html) : FULL_PAGE() }),
    () => runSmoke(DEFAULT_BASE, () => {}),
  );
  for (const u of ['page/', 'clip.webm', 'a0.png', 'assets/og.png']) assert.ok(dropped.includes(DEFAULT_BASE + u), `${u} body dropped\n` + dropped.join('\n'));
  for (const entry of ENTRY_PAGES) assert.ok(!dropped.includes(DEFAULT_BASE + entry), `entry page ${entry || '(home)'} is read, not dropped`);
});

test('runSmoke: a URL linked from two different entry pages is fetched once, not once per linking page', async () => {
  const shared = `<a href="${DEFAULT_BASE}shared">x</a>` + Array.from({ length: MIN_EXPECTED_CHECKS }, (_, i) => `<img src="a${i}.png">`).join('');
  const { calls } = await withStubFetch((url) => {
    if (url.endsWith('/shared')) return { status: 200, body: 'ok' };
    return { status: 200, body: FULL_PAGE('T', shared) };
  }, () => runSmoke(DEFAULT_BASE, () => {}));
  assert.equal(calls.filter(u => u.endsWith('/shared')).length, 1, `shared URL fetched ${calls.filter(u => u.endsWith('/shared')).length} times`);
});
