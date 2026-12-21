// Reading markup as text, the way the generated-note checks need it. One quote-aware tokenizer, shared by the note
// generator and its tests, so no check removes tags with a pattern: a single-pass pattern can leave tag pieces
// behind (CodeQL js/incomplete-multi-character-sanitization) and reads attribute values and quoted '>' wrong.
// A '<' starts a tag only before a letter, '/', '!' or '?'; a tag that never closes, or a quoted value that never
// closes, is a parse error and throws, never text.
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

/** Tokenizes html into { kind: 'text', text } and { kind: 'tag', name, closing, attrs, raw } tokens, honouring
 * quoted attribute values (a '>' inside one is text, not the tag's end). Throws on an unterminated tag or quote. */
export function tokenize(html) {
  const s = String(html), out = [];
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { out.push({ kind: 'text', text: s.slice(i) }); break; }
    if (lt > i) out.push({ kind: 'text', text: s.slice(i, lt) });
    if (!TAG_START.test(s[lt + 1] ?? '')) { out.push({ kind: 'text', text: '<' }); i = lt + 1; continue; }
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

// The block and table tags of the notes: a browser breaks text there, so two amounts across one are two numbers.
export const BLOCK_TAGS = new Set(['article', 'caption', 'div', 'h2', 'h3', 'li', 'p', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']);

/** The visible text of html, entities NOT decoded: text tokens joined, a tag whose full name is in blockTags becomes
 * a space, every other tag nothing, so text separated only by inline tags stays joined ("38,<span>000</span>" reads
 * as one number). Throws (through tokenize) on an unterminated tag or quote. */
export function textOf(html, blockTags = BLOCK_TAGS) {
  let out = '';
  for (const t of tokenize(html)) {
    if (t.kind === 'text') out += t.text;
    else if (blockTags.has(t.name)) out += ' ';
  }
  return out;
}

/** The named character references the pages use. */
export const NAMED_REFS = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', thinsp: '\u2009' };

/** Decodes references written with their ';' in one pass: numeric (&#NN; and &#xHH;) and the named ones `named`
 * maps; an unknown named one becomes `unknown`. A reference without its ';' is left as written although a browser
 * may still decode it, so a caller that must read text as displayed refuses those itself. */
export function decodeCharRefs(text, named = NAMED_REFS, unknown = '\u202f') {
  return String(text).replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z][a-z0-9]*));/gi, (_, h, d, n) => {
    if (h !== undefined) return String.fromCodePoint(parseInt(h, 16));
    if (d !== undefined) return String.fromCodePoint(Number(d));
    return named[n.toLowerCase()] ?? unknown;
  });
}
