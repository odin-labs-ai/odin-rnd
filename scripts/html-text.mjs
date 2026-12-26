// Read markup for the generated-note checks, not as a full HTML renderer. Real tags start with '<' or '</' and an
// ASCII letter and honour quotes. Comments end at '-->' or '--!>', or immediately at '<!-->' or '<!--->'. Other
// '<!' and '<?' forms and '</' before a non-letter end at the first '>'; quotes in those forms are refused.
// Comments and bogus comments are tag tokens. Missing ends throw; other '<' characters stay text.
// The tokenizer does not model how a browser builds its tree (for example stray table tags inside a paragraph,
// or <plaintext>), so callers bound the markup they accept.
import assert from 'node:assert/strict';

const TAG_START = /[A-Za-z/!?]/;
// HTML whitespace is exactly TAB, LF, FF, CR and SPACE.
const WS = new Set(['\t', '\n', '\f', '\r', ' ']);

/** Parses the inside of one complete tag token ("<…>"): full lowercased name (never a prefix: <p-cost> is not <p>),
 * whether it is an end tag, and its attributes as [name, value|null] pairs, values still entity-encoded.
 * Slashes between attributes are skipped; slashes in unquoted values stay in the value. */
function tagToken(raw) {
  let k = 1;
  let closing = false;
  if (raw[k] === '/') { closing = true; k++; }
  while (WS.has(raw[k])) k++;
  let name = '';
  while (k < raw.length - 1 && !WS.has(raw[k]) && raw[k] !== '/' && raw[k] !== '>') { name += raw[k]; k++; }
  const attrs = [];
  for (;;) {
    while (WS.has(raw[k]) || raw[k] === '/') k++;
    if (k >= raw.length - 1 || raw[k] === '>') break;
    let an = '';
    while (k < raw.length - 1 && !WS.has(raw[k]) && raw[k] !== '=' && raw[k] !== '/' && raw[k] !== '>') { an += raw[k]; k++; }
    while (WS.has(raw[k])) k++;
    let av = null;
    if (raw[k] === '=') {
      k++;
      while (WS.has(raw[k])) k++;
      const q = raw[k];
      if (q === '"' || q === "'") { const end = raw.indexOf(q, k + 1); av = raw.slice(k + 1, end); k = end + 1; }
      else { let e = k; while (e < raw.length - 1 && !WS.has(raw[e]) && raw[e] !== '>') e++; av = raw.slice(k, e); k = e; }
    }
    attrs.push([an, av]);
  }
  return { kind: 'tag', name: name.toLowerCase(), closing, attrs, raw };
}

/** Tokenizes html into text and tag tokens. Real tags ('<' or '</' plus an ASCII letter) honour quoted values.
 * Comments end at the first '-->' or '--!>', or immediately for '<!-->' and '<!--->', ignoring quotes; their name
 * is '!--', with no attributes. Other '<!' and '<?' forms and '</' before a non-letter end at the first '>',
 * ignoring quotes, but any quote in those tokens throws. The former read a lowercased name after '<' up to HTML
 * whitespace, '/' or '>', and keep attributes (including 'html' in '<!doctype html>');
 * the latter have name '/' and no attributes. Neither is closing. Missing comment, tag or quote ends throw. */
export function tokenize(html) {
  const s = String(html), out = [];
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { out.push({ kind: 'text', text: s.slice(i) }); break; }
    if (lt > i) out.push({ kind: 'text', text: s.slice(i, lt) });
    if (!TAG_START.test(s[lt + 1] ?? '')) { out.push({ kind: 'text', text: '<' }); i = lt + 1; continue; }
    if (s.startsWith('<!--', lt)) {
      let end;
      if (s.startsWith('<!-->', lt)) end = lt + 5;
      else if (s.startsWith('<!--->', lt)) end = lt + 6;
      else {
        const close = /--!?>/g;
        close.lastIndex = lt + 4;
        const match = close.exec(s);
        assert.ok(match, `an unterminated comment at ${lt}: ${JSON.stringify(s.slice(lt, lt + 40))}`);
        end = close.lastIndex;
      }
      out.push({ kind: 'tag', name: '!--', closing: false, attrs: [], raw: s.slice(lt, end) });
      i = end;
      continue;
    }
    const bogusEnd = s[lt + 1] === '/' && !/[A-Za-z]/.test(s[lt + 2] ?? '');
    if (s[lt + 1] === '!' || s[lt + 1] === '?' || bogusEnd) {
      const end = s.indexOf('>', lt + 2);
      assert.ok(end >= 0, `an unterminated tag at ${lt}: ${JSON.stringify(s.slice(lt, lt + 40))}`);
      const raw = s.slice(lt, end + 1);
      assert.doesNotMatch(raw, /["']/, `a quote in a declaration or bogus comment at ${lt}: ${JSON.stringify(raw)}`);
      out.push(bogusEnd ? { kind: 'tag', name: '/', closing: false, attrs: [], raw } : tagToken(raw));
      i = end + 1;
      continue;
    }
    let quote = '', j = lt + 1;
    for (; j < s.length; j++) {
      const c = s[j];
      if (quote) { if (c === quote) quote = ''; continue; }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === '>') break;
    }
    assert.ok(j < s.length, `an unterminated ${quote ? 'quoted attribute value' : 'tag'} at ${lt}: ${JSON.stringify(s.slice(lt, lt + 40))}`);
    out.push(tagToken(s.slice(lt, j + 1)));
    i = j + 1;
  }
  return out;
}

// The checks treat these tags as breaks: two amounts across one are read as two numbers.
export const BLOCK_TAGS = new Set(['article', 'caption', 'div', 'h2', 'h3', 'li', 'p', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']);

/** The text the tokenizer reads, entities NOT decoded: comments and bogus comments are removed where HTML ends
 * them. This is not a full HTML renderer. Text tokens are joined; a tag whose full name is in blockTags is read as
 * a space, every other tag nothing, so text separated only by inline tags stays joined ("38,<span>000</span>" reads
 * as one number). Throws on missing comment, tag or quote ends, or quotes in declarations or bogus comments. */
export function textOf(html, blockTags = BLOCK_TAGS) {
  let out = '';
  for (const t of tokenize(html)) {
    if (t.kind === 'text') out += t.text;
    else if (blockTags.has(t.name)) out += ' ';
  }
  return out;
}

/** The named character references the pages use. */
export const NAMED_REFS = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', thinsp: '\u2009' });

/** Decodes references written with their ';' in one pass: numeric (&#NN; and &#xHH;) and the named ones `named`
 * maps; an unknown named one becomes `unknown`. A reference without its ';' is left as written although a browser
 * may still decode it, so a caller that must read text as displayed refuses those itself. */
export function decodeCharRefs(text, named = NAMED_REFS, unknown = '\u202f') {
  return String(text).replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z][a-z0-9]*));/gi, (_, h, d, n) => {
    if (h !== undefined) return String.fromCodePoint(parseInt(h, 16));
    if (d !== undefined) return String.fromCodePoint(Number(d));
    const key = n.toLowerCase();
    return Object.hasOwn(named, key) ? named[key] : unknown;
  });
}
