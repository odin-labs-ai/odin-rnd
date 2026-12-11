import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { builtCopy } from './test-build.mjs';
import { runInNewContext } from 'node:vm';

// odin-labs.ai counts R&D page views (GitHub Pages has no analytics): the build adds this site's own beacon file to
// every page, once, in <head>. No page loads a script from another origin.
const walk = directory => readdirSync(directory, { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? walk(`${directory}/${entry.name}`) : [`${directory}/${entry.name}`]);

test('every built page loads the self-hosted view beacon exactly once, inside <head>', () => {
  const dist = join(builtCopy(), 'dist');
  const beacon = resolve(dist, 'assets/view-beacon.js');
  assert.ok(existsSync(beacon), 'the beacon is published with the site');
  const pages = walk(dist).filter(file => file.endsWith('.html'));
  assert.ok(pages.length >= 10, `expected the full site, found ${pages.length} pages`);
  for (const file of pages) {
    const html = readFileSync(file, 'utf8');
    const tags = [...html.matchAll(/<script async src="([^"]*view-beacon\.js)"><\/script>/g)];
    assert.equal(tags.length, 1, `${file} must load the beacon once`);
    assert.equal(resolve(dirname(file), tags[0][1]), beacon, `${file} must load this site's own beacon`);
    assert.ok(tags[0].index < html.indexOf('</head>'), `${file} must load the beacon in <head>`);
    assert.doesNotMatch(html, /<script[^>]+src="https?:\/\//, `${file} must not load a script from another origin`);
  }
});

test('the beacon only reports this site, to the odin-labs.ai counter, and honours GPC and Do Not Track', () => {
  const source = readFileSync('site/assets/view-beacon.js', 'utf8');
  assert.match(source, /'https:\/\/odin-labs\.ai\/api\/rnd-hit\/'/);
  assert.match(source, /globalPrivacyControl === true \|\| navigator\.doNotTrack === '1'/);
  assert.match(source, /credentials: 'omit'/);
  const code = source.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(code, /cookie|localStorage|sessionStorage|indexedDB|sendBeacon/i);
});

// Runs the shipped beacon against a stubbed page and returns the bodies it posted (none when it stays silent).
function posted({ origin, pathname, referrer = '', gpc = false }) {
  const calls = [];
  runInNewContext(readFileSync('site/assets/view-beacon.js', 'utf8'), {
    URL, JSON,
    navigator: { globalPrivacyControl: gpc, doNotTrack: null },
    location: { origin, pathname },
    document: { referrer },
    fetch: (url, init) => { calls.push({ url, init }); return Promise.resolve(); },
  });
  for (const { url, init } of calls) {
    assert.equal(url, 'https://odin-labs.ai/api/rnd-hit/');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.mode, 'no-cors');
    // The counter accepts only the real origin; under 'no-referrer' a spec-following browser sends Origin: null.
    assert.equal(init.referrerPolicy, 'strict-origin');
  }
  return calls.map(({ init }) => JSON.parse(init.body));
}

test('the beacon counts the research host and the legacy origin in one /odin-rnd/ series, and nothing else', () => {
  assert.deepEqual(posted({ origin: 'https://research.odin-labs.ai', pathname: '/' }), [{ path: '/odin-rnd/', ref: '' }]);
  assert.deepEqual(posted({ origin: 'https://research.odin-labs.ai', pathname: '/labs/failover/', referrer: 'https://www.linkedin.com/feed/' }),
    [{ path: '/odin-rnd/labs/failover/', ref: 'www.linkedin.com' }]);
  assert.deepEqual(posted({ origin: 'https://research.odin-labs.ai', pathname: '/labs/', referrer: 'https://research.odin-labs.ai/' }),
    [{ path: '/odin-rnd/labs/', ref: '' }], 'navigation inside the site is not a referring source');
  assert.deepEqual(posted({ origin: 'https://odin-labs-ai.github.io', pathname: '/odin-rnd/labs/' }), [{ path: '/odin-rnd/labs/', ref: '' }]);
  assert.deepEqual(posted({ origin: 'https://odin-labs-ai.github.io', pathname: '/open-docs/' }), []);
  for (const origin of ['https://research.odin-labs.ai.evil.example', 'http://research.odin-labs.ai', 'http://localhost:4173', 'null']) {
    assert.deepEqual(posted({ origin, pathname: '/' }), [], origin);
  }
  assert.deepEqual(posted({ origin: 'https://research.odin-labs.ai', pathname: '/', gpc: true }), []);
  const long = posted({ origin: 'https://research.odin-labs.ai', pathname: '/' + 'a'.repeat(400) });
  assert.equal(long[0].path.length, 160, 'the prefixed path is cut to the counter\'s 160-character cap');
  assert.ok(long[0].path.startsWith('/odin-rnd/'));
});
