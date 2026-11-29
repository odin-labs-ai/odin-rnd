// Pure-function tests only: runSmoke() itself hits the live network and is exercised by hand
// (node scripts/launch-smoke.mjs), not by the regular suite, which must stay deterministic and offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ENTRY_PAGES, originPrefix, extractLinks, metaTags } from './launch-smoke.mjs';

test('originPrefix strips a trailing slash so links on the base page still count as internal', () => {
  assert.equal(originPrefix('https://odin-labs-ai.github.io/odin-rnd/'), 'https://odin-labs-ai.github.io/odin-rnd');
  assert.equal(originPrefix('https://example.com/site'), 'https://example.com/site');
});

test('extractLinks resolves relative hrefs/srcs against the page URL (including ../) and skips non-navigable ones', () => {
  const html = `<a href="../labs/">Labs</a><a href="#top">Top</a><a href="mailto:a@b.co">Mail</a><a href="javascript:void(0)">JS</a><img src="assets/og.png">`;
  const { links, images } = extractLinks(html, 'https://odin-labs-ai.github.io/odin-rnd/experiments/');
  assert.deepEqual(links, ['https://odin-labs-ai.github.io/odin-rnd/labs/']);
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

test('metaTags reads each tag independently and returns null for any that is missing', () => {
  const full = `<title>Odin R&D</title><meta name="description" content="desc"><meta property="og:title" content="og t"><meta property="og:image" content="https://x/og.png"><meta name="twitter:card" content="summary_large_image">`;
  assert.deepEqual(metaTags(full), { title: 'Odin R&D', description: 'desc', ogTitle: 'og t', ogImage: 'https://x/og.png', twitterCard: 'summary_large_image' });
  assert.deepEqual(metaTags('<title>Only title</title>'), { title: 'Only title', description: null, ogTitle: null, ogImage: null, twitterCard: null });
});

test('the entry page list has no duplicates and every path is root-relative', () => {
  assert.equal(new Set(ENTRY_PAGES).size, ENTRY_PAGES.length);
  for (const p of ENTRY_PAGES) assert.ok(p === '' || (p.endsWith('/') && !p.startsWith('/')), p);
});
