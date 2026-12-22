// The page shape gate (scripts/page-shapes.mjs): each refused shape by file and line, the look-alikes that stay allowed,
// the committed pages, and its place at the end of the build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPageShapes, pageShapeProblems } from './page-shapes.mjs';

const problems = html => pageShapeProblems(html, 'x.html');

test('each shape the build\'s string matches would misread is refused, with its file and line', () => {
  for (const [html, what] of [
    [`<p id='in-short'>`, 'id is not written as id="…"'],
    ['<p id=in-short>', 'id is not written as id="…"'],
    ['<p id = "in-short">', 'id is not written as id="…"'],
    ['<p ID="in-short">', 'id is not written as id="…"'],
    ['<a HREF="plan.html">', 'href is not written as href="…"'],
    [`<p = id='in-short'>`, 'a <p> tag with a part that is not an attribute'],
    [`<a class="x" href='plan.html'>`, 'href is not written as href="…"'],
    ['<meta name=description content="x">', 'name is not written as name="…"'],
    [`<meta name="description" content='x'>`, 'content is not written as content="…"'],
    ['<a href="/plan.html">', 'a link from the site root (/plan.html); write it relative to the page'],
    ['<A class="x" href="//example.org/">', 'a link from the site root (//example.org/); write it relative to the page'],
    ['<!-- <div id="glossary-ghost"> -->', 'a tag inside a comment'],
    ['<!-- </p> -->', 'a tag inside a comment'],
    ['<!-- </head> -->', '</head> inside a comment'],
    ['1<!--x-->2', 'a comment inside a word or number'],
    ['1<!--x--><!--y-->2', 'a comment inside a word or number'],
    ['é<!--X-->a', 'a comment inside a word or number'],
    ['<meta data-x="a > b" name="description" content="x">', `a raw ">" inside a meta tag's data-x; write &gt;`],
    ['<meta content="a > b" name="description">', `a raw ">" inside a meta tag's content; write &gt;`],
    [`<a title='see href="plan.html"'>`, 'href= inside the title attribute'],
    ['<a title="see href=" class="plan.html">', 'href= inside the title attribute'],
    [`<div data-copy='<p id="in-short">'>`, 'id= inside the data-copy attribute'],
    ['<meta name="description" content="<!--X-->">', `a raw ">" inside a meta tag's content; write &gt;`],
    ['<p>a</p><!-- never closed', 'a comment that never closes'],
    ['<p title="never closed>', 'a <p> tag or quote that never closes'],
    ['<script>let a;', 'a <script> that never closes'],
  ]) assert.deepEqual(problems(`<main>\n\n${html}`), [`x.html:3: ${what}`], html);
});

test('the shapes the pages use stay allowed: build markers, plain comments, script and style content, > outside a meta tag', () => {
  for (const html of [
    '<!doctype html><main id="main"><!--LAB_TILES--></main>', '<p>one <!-- a note: 2 > 1 --> two</p>', 'word<!--X--> word',
    '<meta name="description" content="a &gt; b">',
    `<script id="s">const a = "<a href='/x'>"; // <!-- <p id=x> -->\n</script>`, `<style>a[href='/x'] { color: red }</style>`,
    '<a href="plan.html" title="a > b">2 < 3</a>', '<a href="https://example.org/">x</a>', '<a href="#top">x</a>', '<link rel="icon" href="/icon.svg">',
    `<img alt='x' width=1 data-id=x>`, '<input name="q" hidden/>',
    '<iframe src="https://example.org/embed?href=x&amp;id=3"></iframe>', '<form action="https://example.org/?id=">',
    '<button data-copy="&lt;a href=&quot;https://example.org/&quot;&gt;">Copy</button>',
  ]) assert.deepEqual(problems(html), [], html);
  // A template's markers are filled in by the build, so one inside a meta tag is fine in site/ and refused in dist/ (above).
  assert.deepEqual(pageShapeProblems('<meta name="description" content="<!--FAILOVER_META_DESCRIPTION-->">', 'x.html', { template: true }), []);
  // After a script the page is read again.
  assert.equal(problems('<script>x</script><p id=x>').length, 1);
});

test('every page under a folder is read, and a folder with no page is a problem', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-shapes-'));
  try {
    mkdirSync(join(dir, 'a/b'), { recursive: true });
    writeFileSync(join(dir, 'a/b/index.html'), '<p>\n<i id=x>');
    writeFileSync(join(dir, 'a/notes.txt'), '<i id=x>');
    assert.deepEqual(checkPageShapes([dir]), [`${join(dir, 'a/b/index.html')}:2: id is not written as id="…"`]);
    assert.deepEqual(checkPageShapes([join(dir, 'none')]), [`${join(dir, 'none')}: no page to check`]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the committed pages pass, and the build runs the gate over site and dist after its last page is written', () => {
  assert.deepEqual(checkPageShapes(['site']), []);
  const build = readFileSync('scripts/build.mjs', 'utf8');
  const at = build.indexOf("const problems = checkPageShapes(['site', 'dist']);\n  if (problems.length) throw new Error(");
  assert.ok(at > 0, 'the build throws on a refused shape');
  assert.ok(at > build.lastIndexOf('writeFileSync(') && at > build.lastIndexOf("useResearchDomain('dist')"), 'after the last write');
});
