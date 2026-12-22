// The page shape gate. Several build steps read this site's own HTML with plain string matches (the note openings, the
// glossary ids, the plan and result links, the meta descriptions, the home page's film player). Each is right only for
// markup written the way the generators write it. This gate refuses, by file and line, the shapes that would fool them,
// in one place, over the committed pages (site/) and the built ones (dist/):
//   - an id, href, name or content attribute not written as name="value" (capitals, single quotes, no quotes, space
//     round the =);
//   - an <a> whose href starts at the site root ("/plan.html");
//   - a tag inside an HTML comment, </head> included (a build marker such as <!--X--> is fine);
//   - a comment with a letter or digit on both sides (a browser shows '1<!--x-->2' as '12');
//   - a raw ">" inside an attribute value of a <meta> tag (a build marker still to be filled in is fine in site/ only);
//   - id=", href=", name=" or content=" inside an attribute value, or a value that ends in href= (?href=x is fine);
//   - a tag with a part this check cannot read as an attribute (<p = id='x'>).
// What sits inside <script> and <style> is not read. A comment, tag or quote that never closes is refused too, because
// nothing after it could be checked. This reads tags and comments only; it does not build a page the way a browser does.
// Not checked: a comment next to a tag ('1<b><!--x-->2</b>' also shows as '12'), and a character reference inside a value
// (id="in&#45;short"). In CI the leak screen fills its own page's slots after this gate has run.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PLAIN = new Set(['id', 'href', 'name', 'content']);
const WORD = /[\p{L}\p{N}]/u;
// A build marker, as the page templates in site/ write it.
const MARKER = /<!--[A-Z0-9_]+-->/g;
// Text inside a value that a match for one of the four attributes would take for the attribute itself.
const INSIDE = /\b(id|href|name|content)\s*=\s*"|\b(href)\s*=\s*$/i;
// One attribute: its name, then the = with any space round it, then its value (quoted, or up to a space or ">").
const ATTRIBUTE = /[\s/]*([^\s/>=][^\s/>=]*)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]*))?/y;

/** Every refused shape in one page, as "label:line: what is wrong". `template`: a page whose build markers are still to be filled in. */
export function pageShapeProblems(html, label, { template = false } = {}) {
  const problems = [];
  const refuse = (at, what) => problems.push(`${label}:${html.slice(0, at).split('\n').length}: ${what}`);
  let i = 0, runStart = -1, runEnd = -1; // runStart, runEnd: comments that follow each other directly
  while ((i = html.indexOf('<', i)) >= 0) {
    const at = i;
    if (html.startsWith('<!--', at)) {
      const close = html.indexOf('-->', at + 4);
      if (close < 0) { refuse(at, 'a comment that never closes'); break; }
      const text = html.slice(at + 4, close);
      if (/<\/head\b/i.test(text)) refuse(at, '</head> inside a comment');
      else if (/<\/?[a-z]/i.test(text)) refuse(at, 'a tag inside a comment');
      if (at !== runEnd) runStart = at;
      i = runEnd = close + 3;
      if (WORD.test(html[runStart - 1] ?? '') && WORD.test(html[i] ?? '')) refuse(at, 'a comment inside a word or number');
      continue;
    }
    const tag = /^<([a-z][^\s/>]*)/i.exec(html.slice(at, at + 64))?.[1].toLowerCase();
    if (!tag) { i = at + 1; continue; }
    i = at + 1 + tag.length;
    let unclosed = false;
    for (;;) {
      ATTRIBUTE.lastIndex = i;
      const m = ATTRIBUTE.exec(html);
      if (!m) break;
      const name = m[1].toLowerCase(), raw = m[3] ?? '', quoted = /^(["'])[^]*\1$/.test(raw) && raw.length > 1;
      if (!quoted && /^["']/.test(raw)) { unclosed = true; break; }
      const value = quoted ? raw.slice(1, -1) : raw, start = i + m[0].indexOf(m[1]);
      if (PLAIN.has(name) && (m[1] !== name || m[2] !== '=' || raw[0] !== '"')) refuse(start, `${name} is not written as ${name}="…"`);
      if (tag === 'a' && name === 'href' && /^\s*\//.test(value)) refuse(start, `a link from the site root (${value}); write it relative to the page`);
      if (tag === 'meta' && (template ? value.replace(MARKER, '') : value).includes('>')) refuse(start, `a raw ">" inside a meta tag's ${name}; write &gt;`);
      const inside = INSIDE.exec(value);
      if (inside) refuse(start, `${(inside[1] ?? inside[2]).toLowerCase()}= inside the ${name} attribute`);
      i = ATTRIBUTE.lastIndex;
    }
    const end = unclosed ? -1 : html.indexOf('>', i);
    if (end < 0) { refuse(at, `a <${tag}> tag or quote that never closes`); break; }
    if (/[^\s/]/.test(html.slice(i, end))) refuse(at, `a <${tag}> tag with a part that is not an attribute`);
    i = end + 1;
    if (tag === 'script' || tag === 'style') {
      const close = new RegExp(`</${tag}[\\s/>]`, 'gi');
      close.lastIndex = i;
      const m = close.exec(html);
      if (!m) { refuse(at, `a <${tag}> that never closes`); break; }
      i = m.index + 1;
    }
  }
  return problems;
}

const htmlFiles = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? htmlFiles(join(dir, e.name)) : /\.html$/i.test(e.name) ? [join(dir, e.name)] : []);

/** Every refused shape in every page under the given folders; site holds the templates. A folder with no page is a problem, never a pass. */
export function checkPageShapes(folders = ['site', 'dist']) {
  return folders.flatMap(folder => {
    const files = existsSync(folder) ? htmlFiles(folder).sort() : [];
    return files.length ? files.flatMap(file => pageShapeProblems(readFileSync(file, 'utf8'), file, { template: folder === 'site' })) : [`${folder}: no page to check`];
  });
}
