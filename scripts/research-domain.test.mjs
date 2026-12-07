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
    'llms.txt': `- [Methods](${old}methods/): how the lab checks. [Recorded](${old}data/experiments.json)`,
    'agents.json': JSON.stringify({ site: old, tools: [{ url: `${old}experiments/`, latestResult: { dataUrl: `${old}data/experiments.json` } }] }, null, 2),
  };
  for (const [name, body] of Object.entries(sources)) writeFileSync(join(dir, name), body);
  useResearchDomain(dir);
  const read = name => readFileSync(join(dir, name), 'utf8');
  assert.equal(read('labs/index.html'), sources['labs/index.html'].replaceAll(old, researchOrigin));
  assert.equal(read('feed.xml'), `<id>${old}stable</id><link href="${researchOrigin}labs/"/>`);
  assert.equal(read('sitemap.xml'), `<loc>${researchOrigin}labs/</loc>`);
  assert.equal(read('robots.txt'), `Sitemap: ${researchOrigin}sitemap.xml`);
  assert.equal(read('record.json'), sources['record.json']);
  assert.equal(read('llms.txt'), sources['llms.txt'].replaceAll(old, researchOrigin));
  assert.deepEqual(JSON.parse(read('agents.json')), JSON.parse(sources['agents.json'].replaceAll(old, researchOrigin)));
  assert.doesNotMatch(read('llms.txt') + read('agents.json'), /odin-labs-ai\.github\.io/);
});

test('a second pass changes nothing, so the land order of the guide and the domain build does not matter', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rnd-domain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const body = `- [Methods](${researchOrigin}methods/)`;
  writeFileSync(join(dir, 'llms.txt'), body);
  useResearchDomain(dir);
  useResearchDomain(dir);
  assert.equal(readFileSync(join(dir, 'llms.txt'), 'utf8'), body);
});
