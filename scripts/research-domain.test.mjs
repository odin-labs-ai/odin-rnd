import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { researchOrigin, useResearchDomain } from './research-domain.mjs';

test('moves public links to the research host and preserves stable evidence identifiers', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rnd-domain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = 'https://odin-labs-ai.github.io/odin-rnd/';
  mkdirSync(join(dir, 'labs'));
  const sources = {
    'labs/index.html': `<link rel="canonical" href="${old}labs/"><meta property="og:image" content="${old}card.png"><a href="../">Home</a>`,
    'feed.xml': `<id>${old}stable</id><link href="${old}labs/"/>`,
    'sitemap.xml': `<loc>${old}labs/</loc>`,
    'robots.txt': `Sitemap: ${old}sitemap.xml`,
    'record.json': JSON.stringify({ source: old }),
  };
  for (const [name, body] of Object.entries(sources)) writeFileSync(join(dir, name), body);
  useResearchDomain(dir);
  const read = name => readFileSync(join(dir, name), 'utf8');
  assert.equal(read('labs/index.html'), sources['labs/index.html'].replaceAll(old, researchOrigin));
  assert.equal(read('feed.xml'), `<id>${old}stable</id><link href="${researchOrigin}labs/"/>`);
  assert.equal(read('sitemap.xml'), `<loc>${researchOrigin}labs/</loc>`);
  assert.equal(read('robots.txt'), `Sitemap: ${researchOrigin}sitemap.xml`);
  assert.equal(read('record.json'), sources['record.json']);
});
