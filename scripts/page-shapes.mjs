// The page shape gate. Several build steps read this site's own HTML with plain string matches (the note openings, the
// glossary ids, the plan and result links, the meta descriptions, the home page's film player). They are right only for
// plain markup, so every page in site/ and dist/ must be written in the one form below. Anything else stops the build.
//   - The file may start with <!doctype html>. After that every "<" starts a tag, a closing tag or a comment.
//   - A tag is <name attribute="value" attribute>, or the same closed with "/>". Names are lower-case ASCII letters and
//     digits (attributes also "-"), plus the SVG attributes viewBox and pathLength. White space before each attribute,
//     and no attribute twice, whatever the case of its letters.
//     A closing tag is exactly </name>.
//   - A value is in double quotes and holds no "<", no ">", and no id=, href=, name= or content= as a word of its own
//     (utm_content= is fine). An id or a name holds no "&". An href starts with "https://", "mailto:", or, with no other
//     scheme before its path, a letter, digit, "#", "?", "." or "_". It holds no backslash, no white space and no "&" except in "&amp;", so none starts at the site root.
//     An id, href, name or content always has a value. Only 404.html may hold a <base>.
//   - A comment holds no "<" and no ">". One side of it is white space or the start or end of the file; the other side is
//     that too, or a tag (a ">" before it, a "<" after it). So it never sits inside a word or number.
//   - <script> and <style> run to their own exact closing tag, and before it hold no "<" that is followed by a letter,
//     "/" or "!". Only the rule on written-out attributes below also reads them. <title> and <textarea> hold no "<" at all. The text of other
//     elements that a browser may read as plain text, such as <noscript>, is read as tags.
//   - No <template>, <iframe>, <object>, <embed>, <noembed>, <noframes>, <xmp> or <plaintext>, and no attribute whose
//     name ends in id, href, name or content but is longer (data-id, data-grid) and that has a value.
//   - No id=", href=", name=" or content=" in text, a comment, a script or a style.
//   - An href has no empty path part ("a//b") and no encoded dot (%2e). A numeric character reference in text or in a
//     value ends in a semicolon.
// In site/ a build marker such as <!--X--> counts as white space, wherever it stands: the build fills it in, and the
// built page is checked. This reads the text of the file; it does not build a page the way a browser does. In CI the
// leak screen writes to its own page after this gate has run.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DOCTYPE = '<!doctype html>', MARKER = /<!--[A-Z0-9_]+-->/g;
const ATTRIBUTE = '[ \\t\\r\\n]+(viewBox|pathLength|[a-z][a-z0-9-]*)(?:="([^"<>]*)")?';
const TOKEN = new RegExp(`<([a-z][a-z0-9]*)((?:${ATTRIBUTE})*)[ \\t\\r\\n]*/?>|</[a-z][a-z0-9]*>|<!--([^<>]*)-->`, 'y');
// The accepted start of a tag that is refused further on, with the white space after it: the place to report.
const TAG_START = new RegExp(`^(?:<[a-z][a-z0-9]*(?:${ATTRIBUTE}(?=[ \\t\\r\\n/>]))*(?:[ \\t\\r\\n]+(?=[^ \\t\\r\\n]))?)?`);
// What these hold is not on the page, or is another page, but a string match reads it.
const INERT = new Set(['template', 'iframe', 'object', 'embed', 'noembed', 'noframes', 'xmp', 'plaintext']);
const BARE_REF = /&#(?!(?:[0-9]+|[xX][0-9a-fA-F]+);)/;
// An attribute written out in text, a comment, a script or a style: a string match reads it as a real one.
const WRITTEN_OUT = /(?<![\w-])(?:id|href|name|content)\s*=\s*"/i;
const isSpace = c => c === undefined || /[ \t\r\n]/.test(c);

function valueProblem(name, value) {
  if (value !== undefined && /.(?:id|href|name|content)$/.test(name)) return `${name}, which a string match reads as the attribute it ends with`;
  if (BARE_REF.test(value ?? '')) return 'a numeric character reference with no semicolon';
  if (value === undefined) return ['id', 'href', 'name', 'content'].includes(name) ? `${name} with no value` : null;
  if (/\b(?:id|href|name|content)\s*=/i.test(value)) return `an attribute inside the ${name} value`;
  if ((name === 'id' || name === 'name') && value.includes('&')) return `a character reference in the ${name}`;
  if (name === 'href' && !/^(?:https:\/\/|mailto:|(?![^/?#]*:)[A-Za-z0-9#?._])(?:[^\\\s&]|&amp;)*$/.test(value)) return 'an href that is not a full or page-relative link';
  if (name === 'href' && /%2e/i.test(value)) return 'an href with an encoded dot';
  if (name === 'href' && value.replace(/^https:\/\//, '').replace(/[?#].*$/, '').includes('//')) return 'an href with an empty path part';
  return null;
}

/** The first shape in one page that is not the accepted form, as "line: what is wrong: the text there"; null if none.
 *  `template`: a page whose build markers are still to be filled in. `base`: the page may hold a <base>. */
export function pageShapeProblem(source, { template = false, base = false } = {}) {
  const html = template ? source.replace(MARKER, ' ') : source;
  const refuse = (at, what) => `${html.slice(0, at).split('\n').length}: ${what}: ${html.slice(at, at + 80).split('\n')[0]}`;
  const find = (from, to, re, what) => { const i = html.slice(from, to).search(re); return i < 0 ? null : refuse(from + i, what); };
  const writtenOut = (from, to) => find(from, to, WRITTEN_OUT, 'an attribute written out where there is no tag');
  const inText = (from, to) => find(from, to, BARE_REF, 'a numeric character reference with no semicolon') ?? writtenOut(from, to);
  let textFrom = 0; // where the text not read yet starts
  let tagEnd = -1; // where the last tag ended: a ">" anywhere else is text
  for (let at = html.startsWith(DOCTYPE) ? DOCTYPE.length : 0; (at = html.indexOf('<', at)) >= 0; at = TOKEN.lastIndex) {
    const bad = inText(textFrom, at);
    if (bad) return bad;
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(html);
    if (!m) return refuse(at + TAG_START.exec(html.slice(at))[0].length, 'not a tag or comment in the accepted form');
    const [, tag, attributes = '', , , comment] = m, end = TOKEN.lastIndex;
    if (tag === 'base' && !base) return refuse(at, 'a <base>, which moves every link on the page');
    if (INERT.has(tag)) return refuse(at, `a <${tag}>, whose content is not on the page`);
    const before = isSpace(html[at - 1]), after = isSpace(html[end]);
    if (comment !== undefined && !(before && (after || html[end] === '<')) && !(after && at === tagEnd)) return refuse(at, 'a comment that touches text, or has a tag on both sides');
    if (comment !== undefined && writtenOut(at, end)) return writtenOut(at, end);
    const seen = new Set();
    for (const { 0: whole, 1: name, 2: value, index } of attributes.matchAll(new RegExp(ATTRIBUTE, 'g'))) {
      const what = seen.has(name.toLowerCase()) ? `a second ${name} on one tag` : valueProblem(name, value);
      seen.add(name.toLowerCase());
      if (what) return refuse(at + 1 + tag.length + index + whole.search(/\S/), what);
    }
    if (comment === undefined) tagEnd = end;
    if (tag === 'script' || tag === 'style') {
      const stop = html.slice(end).search(/<[a-z\/!]/i);
      if (stop < 0 || !html.startsWith(`</${tag}>`, end + stop)) return refuse(at, `a <${tag}> without its exact closing tag, or with something like a tag or a comment in it`);
      if (writtenOut(end, end + stop)) return writtenOut(end, end + stop);
      TOKEN.lastIndex = end + stop;
    }
    textFrom = TOKEN.lastIndex;
    if ((tag === 'title' || tag === 'textarea') && !new RegExp(`^[^<]*</${tag}>`).test(html.slice(end))) return refuse(at, `a <${tag}> with a tag in it, or not closed`);
  }
  return inText(textFrom, html.length);
}

const htmlFiles = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  statSync(join(dir, e.name)).isDirectory() ? htmlFiles(join(dir, e.name)) : /\.html$/i.test(e.name) ? [join(dir, e.name)] : []);

/** Throws, naming each file and line, unless every page under each folder is in the accepted form; 'site' holds the
 *  templates. A folder with no page is a problem, never a pass. The build's last step. */
export function requirePageShapes(folders) {
  const problems = folders.flatMap(folder => {
    const files = existsSync(folder) ? htmlFiles(folder).sort() : [];
    if (!files.length) return [`${folder}: no page to check`];
    return files.flatMap(file => {
      const problem = pageShapeProblem(readFileSync(file, 'utf8'), { template: folder === 'site', base: file === join(folder, '404.html') });
      return problem ? [`${file}:${problem}`] : [];
    });
  });
  if (problems.length) throw new Error('Page shapes refused:\n' + problems.join('\n'));
}
