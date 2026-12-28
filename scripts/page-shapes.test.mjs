// The page shape gate (scripts/page-shapes.mjs): the shapes it refuses, the ones the pages use, and its place in the build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pageShapeProblem, requirePageShapes } from './page-shapes.mjs';

const REFUSED = {
  'not a tag or comment in the accepted form': [
    `<p id='x'>`, '<p id=x>', '<p id = "x">', '<p ID="x">', '<P>', '<p = id="x">', '<p "junk">', '<p <span>',
    '<a title="x"href="plan.html">', '<a/href="plan.html">', '<a\u00a0href="plan.html">', '<a-card href="plan.html">', `<x-İİ id='bad'>`,
    '<a title="a > b" href="plan.html">', '<link title="</head>">', '<div title="<!--">', '<div title="-->">', '<meta content="<!--X-->">',
    '<p>text</p', '</p >', '</P>', '<p title="never closed>', '2 < 3', '<!doctype html>',
    '<!-- <div id="ghost"> -->', '<!-- </head> -->', '<!-- never closed', '<!-->', '<!-- a --!>',
  ],
  'a comment that touches text, or has a tag on both sides': [
    '1<!--x-->2', '1<!--x--> 2', '1 <!--x-->2', '1.<!--x-->2', '1,<!--x-->234', '𐐀<!--x-->a', '1 <!--x--><!--y-->2', '1<b><!--x-->2</b>', '<b>1</b><!--x--><b>2</b>', 'a<!--X-->b', '2 ><!--x--> 1',
  ],
  'an attribute inside the title value': ['<p title="see id=">', '<p title="name= ">', '<p title="CONTENT=">', '<a title="see href=plan.html">', '<p title="?id=3">'],
  'a second href on one tag': ['<a href="other.html" href="plan.html">'],
  'a second viewbox on one tag': ['<svg viewBox="0 0 1 1" viewbox="0 0 2 2">'],
  'a second pathlength on one tag': ['<path pathLength="1" pathlength="2">'],
  ...Object.fromEntries(['template', 'iframe', 'object', 'embed', 'noembed', 'noframes', 'xmp', 'plaintext'].map(tag => [`a <${tag}>, whose content is not on the page`, [`<${tag}><a href="plan.html">Plan</a></${tag}>`]])),
  ...Object.fromEntries(['data-id', 'data-href', 'data-name', 'data-content', 'data-grid'].map(name => [`${name}, which a string match reads as the attribute it ends with`, [`<p ${name}="in-short">`]])),
  'an attribute written out where there is no tag': ['<!-- id="opening-why" -->', '<!-- see href="https://doi.org/10.1/x" -->', '<p>id="in-short"</p>', `<script>const s = 'name="x"';</script>`, '<style>a[href="x"] { color: red }</style>'],
  'an href with an encoded dot': ['<a href="./%2e%2e/../plan.html">', '<a href="a/%2E%2E/plan.html">'],
  'an href with an empty path part': ['<a href="other//../plan.html">', '<a href="https://example.org/a//b">'],
  'a numeric character reference with no semicolon': ['&#102used', '&#x20AC 2 percent', '&#;', '<p title="&#102used">', '<title>&#102used</title>', '&#102used\n<p id=x>'],
  'id with no value': ['<div id>'],
  'href with no value': ['<a href>'],
  'name with no value': ['<meta name>'],
  'content with no value': ['<meta content>'],
  'a character reference in the name': ['<meta name="a&#45;b">'],
  'a <base>, which moves every link on the page': ['<base href="https://example.org/">'],
  'a character reference in the id': ['<p id="in&#45;short">'],
  'an href that is not a full or page-relative link': ['/plan.html', '//example.org/', '\\plan.html', 'a\\plan.html', ' /plan.html', '&#47;plan.html', 'a&#92;plan.html', 'plan&Tab;.html', 'plan&Amp;.html', 'HTTPS://example.org/', 'https:/plan.html', 'https:plan.html', 'http://example.org/', 'javascript:x', ''].map(h => `<a href="${h}">`).concat('<area href="/plan.html">', '<link href="/icon.svg">'),
  'a <script> without its exact closing tag, or with something like a tag or a comment in it': [`<script>const s = '<a href="plan.html">Plan</a>';</script>`, `<script>const s = '<div id="glossary-ghost">';</script>`, `<script>const s = '<meta name="description" content="x">';</script>`, '<script>x', '<script>x</script ', '<script>x</script >', '<script>x</SCRIPT>', '<script>"<!--"</script>', '<script>"</head>"</script>', '<script>"</header>"</script>'],
  'a <title> with a tag in it, or not closed': ['<title></head></title>', '<title><a href="plan.html">x</a></title>', '<title>x', '<p></title></p><title>x'],
  'a <textarea> with a tag in it, or not closed': ['<textarea><p></textarea>'],
  'a <style> without its exact closing tag, or with something like a tag or a comment in it': ['<style>p::after { content: "</script>" }</style>', '<style>p{}</style/'],
};

test('every shape outside the accepted form is refused, with its line', () => {
  for (const [what, shapes] of Object.entries(REFUSED)) for (const html of shapes) {
    assert.ok(pageShapeProblem(`<main>\n\n${html}`)?.startsWith(`3: ${what}: `), `${html} gave ${pageShapeProblem(`<main>\n\n${html}`)}`);
  }
  assert.match(pageShapeProblem('<script>x</script><p id=x>'), /^1: not a tag/, 'after a script the page is read again');
});

test('a refused attribute is reported on its own line', () => {
  assert.match(pageShapeProblem(`<p>\n<a\n  class="x"\n  href='/plan.html'>`), /^4: not a tag or comment in the accepted form: href='/);
  assert.match(pageShapeProblem('<p>\n<a\n  class="x"\n  href="/plan.html">'), /^4: an href that is not a full or page-relative link: href="\/plan\.html">/);
});

test('the shapes the pages use are accepted', () => {
  assert.equal(pageShapeProblem('<base href="https://example.org/">', { base: true }), null, 'the 404 page');
  for (const html of [
    '<!doctype html>\n<html lang="en">', '<p>one <!-- a note --write --> two</p>', '<p>one</p> <!--x--><p>', '<p><!--x--> one</p>', '<!--x-->',
    '<meta name="description" content="a &gt; b">', '<a href="plan.html" title="a &gt; b">2 &lt; 3 > 1</a>', '<a\n  href="https://example.org/?utm_content=x">', '<a href="#top">', '<a href="../x.html">',
    '<input name="q" hidden/>', '<svg viewBox="0 0 1 1"><path d="M0 0" pathLength="1" /></svg>',
    '<script id="s">if (a < b && c <= 2) go("x");</script>', `<style>a[href='/x'] > b { color: red }</style>`,
    '<p>re&#102;used, R&D and &#x20AC;2</p>', '<script>s = s.replace(/&#/g, "&#123");</script>', '<style>p::after { content: "&#123" }</style>', '<details data-said></details>', '<title>1 &lt; 2</title>', '<script>x</script><!--x--> <p>', '<a href="x.html?a=1&amp;b=2">',
  ]) assert.equal(pageShapeProblem(html), null, html);
  // A template's markers are filled in by the build; the built page is checked without this allowance.
  for (const html of ['<meta content="<!--X--> more">', 'word.<!--X--></p>']) {
    assert.equal(pageShapeProblem(html, { template: true }), null, html);
    assert.ok(pageShapeProblem(html), html);
  }
});

test('the call the build makes throws on a refused page and on a folder with no page, and the committed pages pass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-shapes-')), page = join(dir, 'a/b/index.html');
  try {
    mkdirSync(join(dir, 'a/b'), { recursive: true });
    writeFileSync(join(dir, 'a/notes.txt'), '<i id=x>');
    assert.throws(() => requirePageShapes([dir]), { message: `Page shapes refused:\n${dir}: no page to check` });
    writeFileSync(page, '<p>\n<i id=x>');
    assert.throws(() => requirePageShapes(['site', dir]), { message: `Page shapes refused:\n${page}:2: not a tag or comment in the accepted form: id=x>` });
    writeFileSync(page, '<p>\n<i id="x">');
    requirePageShapes(['site', dir]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // The build cannot run inside this test; its last two lines are this call, so nothing is written after it.
  assert.ok(readFileSync('scripts/build.mjs', 'utf8').endsWith("\nconst { requirePageShapes } = await import('./page-shapes.mjs');\nrequirePageShapes(['site', 'dist']);\n"));
});
