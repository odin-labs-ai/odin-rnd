// A fast, read-only smoke check of the LIVE public site (not the build output scripts/check.mjs already covers).
// Fetches the pages a launch visitor is most likely to land on or follow to, checks each one loads, checks every
// same-site URL those pages reference through <a href>, <img src>/<img srcset>, <source src>/<source srcset> and
// <video src>/<video poster> resolves, and checks each page's own OG/Twitter card (what a link-sharing preview
// would show). It does not read CSS, scripts or icons. No browser, no write access, no secrets: plain fetch()
// against the public URL, runs on a GitHub-hosted runner.
//
//   node scripts/launch-smoke.mjs [base-url]   default base-url: https://research.odin-labs.ai/
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The site's public address. The old GitHub Pages project URL answers every page with a 301 to this host, so it
// is not a second place to check: pointing this script at it would only test that redirect, and is refused below.
export const DEFAULT_BASE = 'https://research.odin-labs.ai/';
// The pages a first-time, launch-day visitor is most likely to open directly or follow one link to.
export const ENTRY_PAGES = ['', 'labs/', 'experiments/', 'journal/', 'one-pager/', 'probe/', 'work-with-us/', 'partners/'];
// A floor, not a target: if a run finds fewer same-site links+images than this across all 8 pages, the
// extraction itself is almost certainly broken (a changed markup shape, an empty response, ...) and the run
// must not report PASS just because nothing it looked at happened to be broken - it looked at nothing. Counts
// same-site URLs only: an off-site link or image (collected by extractLinks, but never fetched - see runSmoke)
// proves nothing about whether this site's own links still work, so it must not be able to satisfy this floor.
export const MIN_EXPECTED_CHECKS = 20;

/** null if `base` is an https URL whose origin is exactly DEFAULT_BASE's; otherwise the reason it was refused. An
 * allowlist of the one known-good origin, not a denylist of hosts to refuse: a denylist of "special-use"
 * addresses (loopback, private ranges, link-local/cloud-metadata, ...) has to name every spelling a host can
 * take - including an IPv4-mapped IPv6 literal in hex (Node's own URL#hostname for "::ffff:127.0.0.1" is
 * "[::ffff:7f00:1]", brackets included, not the dotted form), a trailing-dot DNS root label ("localhost."), and
 * any *.localhost subdomain - and is wrong by construction for everything it does not think to name. The
 * protocol is checked on its own, not folded into the origin comparison: a "blob:https://research.odin-labs.ai/x"
 * URL's own origin is that of the https URL it wraps, so origin equality alone accepts it, and resolving an
 * entry against it later throws. This script only ever has one real target, so there is nothing to allowlist
 * beyond it. Pure: no I/O, no DNS. */
export function invalidBaseUrlReason(base) {
  let u;
  try { u = new URL(base); } catch { return `"${base}" is not a valid URL`; }
  const want = new URL(DEFAULT_BASE).origin;
  if (u.protocol !== 'https:' || u.origin !== want) return `"${base}" is not an https URL whose origin is ${want} - refused`;
  return null;
}

// Allowlist, not a denylist of schemes to skip: this only ever fetch()es what it resolves, so the one thing that
// matters is that the resolved URL is actually http(s) - a denylist of "dangerous" schemes (mailto:, javascript:,
// data:, ...) is exactly the incomplete-by-construction check CodeQL flags, and there is no reason to accept
// anything this check doesn't recognize as fetchable in the first place.
const isHttpUrl = (href, base) => { try { return /^https?:$/.test(new URL(href, base).protocol); } catch { return false; } };

// Same origin AND the same path prefix as `base` (not a raw string prefix of the URL, which a sibling path like
// ".../labs-other/" would also match for a base of ".../labs/"): a base may name one section of the site, and
// origin equality alone is then not "the same site". For the default root base every same-origin path qualifies.
export function isSameSite(url, base) {
  try {
    const u = new URL(url), b = new URL(base);
    if (u.origin !== b.origin) return false;
    const prefix = b.pathname.replace(/\/$/, '');
    return u.pathname === prefix || u.pathname.startsWith(prefix + '/');
  } catch { return false; }
}

// The HTML tokenizer's whitespace: tab, line feed, form feed, carriage return and space - not JavaScript's wider \s,
// which also takes a no-break space (one a character reference can put in a value) for a separator.
const isHtmlSpace = (c) => c === '\t' || c === '\n' || c === '\f' || c === '\r' || c === ' ';
const isAsciiAlpha = (c) => c !== undefined && /^[A-Za-z]$/.test(c);

/** Reads the start or end tag that begins with "<" at `html[i]`, following the HTML tokenizer's tag states: the
 * name runs to whitespace, "/" or ">"; each attribute name runs to whitespace, "/", ">" or "=" (a leading "="
 * included); a value is double-quoted, single-quoted (either may hold ">" and the other quote) or unquoted (to
 * whitespace or ">", quotes included); "/" between attributes is skipped. Names are lowercased; if one repeats, the
 * first wins, as in a browser. Returns {name, attrs (name -> raw value, "" for a valueless one), end (the index just
 * past ">"), selfClosing (the ">" follows a "/" that is not part of an unquoted value, as in "<br/>")}, or null if
 * the document ends inside the tag - a browser drops such a tag. Pure. */
function readTag(html, i) {
  const n = html.length;
  let j = i + 1;
  if (html[j] === '/') j++;
  const nameStart = j;
  while (j < n && !isHtmlSpace(html[j]) && html[j] !== '/' && html[j] !== '>') j++;
  const name = html.slice(nameStart, j).toLowerCase();
  const attrs = new Map();
  for (;;) {
    const gapStart = j;
    while (j < n && (isHtmlSpace(html[j]) || html[j] === '/')) j++;
    if (j >= n) return null;
    if (html[j] === '>') return { name, attrs, end: j + 1, selfClosing: j > gapStart && html[j - 1] === '/' };
    const attrStart = j++;
    while (j < n && !isHtmlSpace(html[j]) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') j++;
    const attrName = html.slice(attrStart, j).toLowerCase();
    while (j < n && isHtmlSpace(html[j])) j++;
    let value = '';
    if (html[j] === '=') {
      j++;
      while (j < n && isHtmlSpace(html[j])) j++;
      if (html[j] === '"' || html[j] === "'") {
        const close = html.indexOf(html[j], j + 1);
        if (close < 0) return null;
        value = html.slice(j + 1, close);
        j = close + 1;
      } else {
        const valueStart = j;
        while (j < n && !isHtmlSpace(html[j]) && html[j] !== '>') j++;
        value = html.slice(valueStart, j);
      }
    }
    if (!attrs.has(attrName)) attrs.set(attrName, value);
  }
}

// HTML's whole table of named character references (scripts/html-named-references.json, the WHATWG list): every name
// with its ";", and the 106 legacy names a browser also reads without one. Read once, at load; the workflow's sparse
// checkout includes the file. A name not in the table is left as written, as a browser leaves an unknown one.
const NAMED_REFS = JSON.parse(readFileSync(new URL('./html-named-references.json', import.meta.url), 'utf8')).references;
// The HTML numeric-reference fix-ups: 0x80-0x9F name windows-1252 characters, not C1 controls.
const WINDOWS_1252 = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6,
  0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c,
  0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};
const fromNumericRef = (n) => {
  if (!(n > 0) || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return '\ufffd';
  return String.fromCodePoint(WINDOWS_1252[n] ?? n);
};

/** `value` with its character references decoded in one pass, as the HTML tokenizer decodes them: a numeric
 * reference (decimal or hex) with or without its ";", and a named one as the longest name in the table at its start
 * ("&notin;" is "∉", "&notit;" in text is "¬it;"). In an attribute value (`inAttribute`, the default) a
 * legacy name read without its ";" stays as written when the next character is "=" or a letter or digit, so
 * "?a=1&copy=2" keeps its "&copy"; in text (title) it decodes regardless, so "&copy=2026" is "©=2026". One pass:
 * "&amp;#32;" is "&#32;", not " ". Pure. */
function decodeCharRefs(value, inAttribute = true) {
  return value.replace(/&(?:#[xX]([0-9A-Fa-f]+);?|#([0-9]+);?|([A-Za-z0-9]+;?))/g, (ref, hex, dec, run, at, all) => {
    if (hex !== undefined) return fromNumericRef(parseInt(hex, 16));
    if (dec !== undefined) return fromNumericRef(parseInt(dec, 10));
    for (let k = run.length; k > 0; k--) {
      const name = run.slice(0, k);
      if (!Object.hasOwn(NAMED_REFS, name)) continue;
      const after = k < run.length ? run[k] : all[at + ref.length];
      if (inAttribute && !name.endsWith(';') && after !== undefined && /[=A-Za-z0-9]/.test(after)) return ref;
      return NAMED_REFS[name] + run.slice(k);
    }
    return ref;
  });
}

/** The decoded value of attribute `name` on a tag readTag returned, or null if the tag lacks it. */
function attrOf(tag, name) {
  const raw = tag.attrs.get(name.toLowerCase());
  return raw === undefined ? null : decodeCharRefs(raw);
}

/** The value of attribute `name` on tag text `tag`, in any of the three HTML quoting forms, in any attribute order,
 * with its character references decoded (a browser reads href="/a?x=1&amp;y=2" as "/a?x=1&y=2"). Returns null if
 * the attribute is absent. Walks the tag's attributes one by one (readTag) and compares whole names,
 * case-insensitively, rather than searching the tag text for "name=": a search also matches the tail of a longer
 * name ("data-href" for "href", "data-content" for "content") and text inside another attribute's quoted value
 * (title="x href=ok"), either of which would read a value the browser never uses. If a name repeats, the first one
 * wins, as it does in a browser. A valueless attribute reads as "". Pure: no I/O. */
export function attr(tag, name) {
  if (tag[0] !== '<' || !isAsciiAlpha(tag[1])) return null;
  const parsed = readTag(tag, 0);
  return parsed ? attrOf(parsed, name) : null;
}

// Elements whose content is text, not markup, up to their own end tag, when they start in HTML content: a "<" there
// opens no tag and "<!--" no comment. (A browser also decodes character references in title and textarea text; only
// title text is kept here.) Inside SVG or MathML content none of these is special.
const RAW_TEXT = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'title', 'textarea']);
// HTML elements that have no end tag, so they never stay open around the tags after them.
const VOID = new Set('area base basefont bgsound br col embed frame hr img input keygen link meta param source track wbr'.split(' '));
// Start tags that end SVG/MathML content: the browser closes the open SVG or MathML elements and reads the tag as HTML.
const BREAKOUT = new Set(('b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li '
  + 'listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var').split(' '));
// SVG/MathML elements whose children are read as HTML again (the HTML and MathML text integration points).
const isHtmlIntegrationPoint = (el) => (el.ns === 'svg' && (el.name === 'foreignobject' || el.name === 'desc' || el.name === 'title'))
  || (el.ns === 'math' && el.name === 'annotation-xml' && /^(?:text\/html|application\/xhtml\+xml)$/i.test(el.encoding ?? ''));
const isMathTextIntegrationPoint = (el) => el.ns === 'math' && ['mi', 'mo', 'mn', 'ms', 'mtext'].includes(el.name);
const isForeign = (el) => el !== undefined && el.ns !== 'html';

/** Index of the "<" of the end tag that closes a script body starting at `html[i]`, or -1 if the document ends first.
 * Follows the tokenizer's script-data states, not just the first "</script": "<!--" enters the escaped state, where
 * "<script" (then whitespace, "/" or ">") enters the double-escaped state; there "</script" is text and only moves
 * back to escaped; "-->" (its dashes may be those of the "<!--") returns to plain script data from either. Only in
 * plain or escaped script data does "</script" end the body. Linear. Pure. */
function scriptBodyEnd(html, i) {
  const n = html.length;
  const scriptAt = (k) => html.slice(k, k + 6).toLowerCase() === 'script' && k + 6 < n
    && (isHtmlSpace(html[k + 6]) || html[k + 6] === '/' || html[k + 6] === '>');
  let state = 'data';
  for (let k = i; k < n; k++) {
    const c = html[k];
    if (c === '>' && state !== 'data' && html[k - 1] === '-' && html[k - 2] === '-') { state = 'data'; continue; }
    if (c !== '<') continue;
    const endTag = html[k + 1] === '/' && scriptAt(k + 2);
    if (state === 'data') {
      if (endTag) return k;
      if (html.startsWith('<!--', k)) { state = 'escaped'; k += 3; }
    } else if (state === 'escaped') {
      if (endTag) return k;
      if (scriptAt(k + 1)) state = 'double';
    } else if (endTag) {
      state = 'escaped';
    }
  }
  return -1;
}

/** Every start tag in `html`, in document order, read in ONE forward pass the way the HTML tokenizer reads a page,
 * so each piece of text is read in its real context: "<!--" opens a comment only between tags (inside a quoted
 * attribute value it is just text, as data-x="<!--" is), a tag-shaped string inside another tag's quoted value is
 * part of that value, not a tag, and the body of a raw-text element (script, style, title, textarea, ...) started in
 * HTML content is text up to its own end tag (for a script, following the escaped and double-escaped script states).
 * Inside SVG/MathML content (outside its HTML integration points) no element is raw text, "/>" closes an element, a
 * CDATA section is text, and a breakout tag (img, div, p, meta, ...) returns to HTML. Doctypes, "<?...>" and "<!...>"
 * are skipped to their ">", end tags are read (quotes and all) and close what they name. Each result is readTag's,
 * plus `ns` ("html", "svg" or "math") and `text` (decoded) for a <title> read as HTML. If the document ends inside
 * a comment, tag, raw-text body or other construct, or a <plaintext> turns the rest into text, nothing after it is
 * markup to a browser either; the array's `unread` property then says where that happened (null otherwise). The tree
 * is modelled only as far as SVG/MathML nesting needs; a stray HTML end tag inside SVG content closes up to the
 * element it names. Linear in the page's length. Pure. */
function startTagsIn(html) {
  const tags = [];
  const n = html.length;
  // Positions only move forward, so each needle's next occurrence is searched for once, not once per position.
  const found = new Map();
  const find = (needle, from) => {
    const hit = found.get(needle);
    if (hit && from >= hit.from && (hit.at < 0 || hit.at >= from)) return hit.at;
    const at = html.indexOf(needle, from);
    found.set(needle, { from, at });
    return at;
  };
  // "<!-->" and "<!--->" are empty comments; otherwise the first "-->" or "--!>" ends one.
  const commentEnd = (k) => {
    if (html.startsWith('>', k + 4)) return k + 5;
    if (html.startsWith('->', k + 4)) return k + 6;
    const ends = [find('-->', k + 4), find('--!>', k + 4)].filter((e) => e >= 0);
    if (!ends.length) return -1;
    const e = Math.min(...ends);
    return e + (html.startsWith('-->', e) ? 3 : 4);
  };
  // The open SVG/MathML subtree, outermost first (and the HTML elements open inside its integration points); empty
  // in plain HTML content.
  const open = [];
  // How many elements of each name are open, so an end tag naming none of them is dropped without walking the stack
  // (each element is then pushed and popped at most once, and the whole pass stays linear).
  const openCount = new Map();
  const push = (el) => { open.push(el); openCount.set(el.name, (openCount.get(el.name) ?? 0) + 1); };
  const pop = () => { const el = open.pop(); openCount.set(el.name, openCount.get(el.name) - 1); };
  const current = () => open[open.length - 1];
  const popToHtml = () => {
    while (isForeign(current()) && !isHtmlIntegrationPoint(current()) && !isMathTextIntegrationPoint(current())) pop();
  };
  let unread = null;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    i = lt;
    const next = html[i + 1];
    if (html.startsWith('<!--', i)) {
      const end = commentEnd(i);
      if (end < 0) { unread = 'the document ends inside a comment'; break; }
      i = end;
      continue;
    }
    if (isForeign(current()) && html.startsWith('<![CDATA[', i)) {
      const end = find(']]>', i + 9);
      if (end < 0) { unread = 'the document ends inside a CDATA section'; break; }
      i = end + 3;
      continue;
    }
    if (next === '!' || next === '?' || (next === '/' && !isAsciiAlpha(html[i + 2]))) {
      const gt = find('>', i + 2);
      if (gt < 0) { unread = `the document ends inside a "${html.slice(i, i + 2)}" declaration`; break; }
      i = gt + 1;
      continue;
    }
    if (next !== '/' && !isAsciiAlpha(next)) { i++; continue; }
    const tag = readTag(html, i);
    if (!tag) { unread = 'the document ends inside a tag'; break; }
    i = tag.end;
    const cur = current();
    if (next === '/') {
      if (!open.length) continue;
      if ((tag.name === 'br' || tag.name === 'p') && isForeign(cur) && !isHtmlIntegrationPoint(cur) && !isMathTextIntegrationPoint(cur)) {
        popToHtml();
        continue;
      }
      if (openCount.get(tag.name) > 0) { while (current().name !== tag.name) pop(); pop(); }
      continue;
    }
    const readAsForeign = isForeign(cur) && !isHtmlIntegrationPoint(cur)
      && !(isMathTextIntegrationPoint(cur) && tag.name !== 'mglyph' && tag.name !== 'malignmark')
      && !(cur.ns === 'math' && cur.name === 'annotation-xml' && tag.name === 'svg');
    if (readAsForeign) {
      const breaksOut = BREAKOUT.has(tag.name) || (tag.name === 'font' && ['color', 'face', 'size'].some((a) => tag.attrs.has(a)));
      if (!breaksOut) {
        tag.ns = cur.ns;
        tags.push(tag);
        if (!tag.selfClosing) push({ name: tag.name, ns: cur.ns, encoding: attrOf(tag, 'encoding') });
        continue;
      }
      popToHtml();
    }
    if (tag.name === 'svg' || tag.name === 'math') {
      tag.ns = tag.name;
      tags.push(tag);
      if (!tag.selfClosing) push({ name: tag.name, ns: tag.name, encoding: null });
      continue;
    }
    tag.ns = 'html';
    tags.push(tag);
    if (tag.name === 'plaintext') { unread = 'a <plaintext> element turns the rest of the document into text'; break; }
    if (RAW_TEXT.has(tag.name)) {
      let close;
      if (tag.name === 'script') {
        close = scriptBodyEnd(html, i);
      } else {
        const re = new RegExp(`</${tag.name}[\\t\\n\\f\\r />]`, 'gi');
        re.lastIndex = i;
        close = re.exec(html)?.index ?? -1;
      }
      if (tag.name === 'title') tag.text = decodeCharRefs(html.slice(i, close < 0 ? n : close), false);
      const endTag = close < 0 ? null : readTag(html, close);
      if (!endTag) { unread = `the document ends inside a <${tag.name}> element`; break; }
      i = endTag.end;
      continue;
    }
    if (open.length && !VOID.has(tag.name)) push({ name: tag.name, ns: 'html', encoding: null });
  }
  tags.unread = unread;
  return tags;
}

/** Null if every part of `html` is read as a browser reads it; otherwise where the rest of the page stops being
 * markup (the document ends inside a comment, a tag, a <title> or <script> body, ...; or a <plaintext> starts). A
 * browser shows none of the links, images or card tags after that point, so a page cut off there is broken even if
 * everything before it checks out. Pure. */
export function unreadMarkup(html) {
  return startTagsIn(html).unread;
}

/** The URLs in a srcset attribute value, in order, following the HTML "parse a srcset attribute" steps: each
 * candidate's URL is a run of non-whitespace characters (HTML whitespace: a decoded no-break space is part of a URL), so a URL may itself contain a comma; trailing commas
 * end a candidate with no descriptors; otherwise the descriptors ("800w", "2x") run to the next comma outside
 * parentheses. Splitting on every comma instead would cut a comma-bearing URL into pieces that do not exist and
 * report them as broken. Pure. */
export function srcsetUrls(srcset) {
  const urls = [];
  let i = 0;
  while (i < srcset.length) {
    while (i < srcset.length && (isHtmlSpace(srcset[i]) || srcset[i] === ',')) i++;
    const start = i;
    while (i < srcset.length && !isHtmlSpace(srcset[i])) i++;
    let url = srcset.slice(start, i);
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
    } else {
      for (let depth = 0; i < srcset.length && (srcset[i] !== ',' || depth > 0); i++) {
        if (srcset[i] === '(') depth++;
        else if (srcset[i] === ')' && depth > 0) depth--;
      }
    }
    if (url) urls.push(url);
  }
  return urls;
}

/** Every http(s) URL `html` links to or embeds, resolved against `pageUrl`, in any HTML quoting form: `links`
 * from <a href>, `images` from <img src>, every <img srcset> and <source srcset> candidate (a narrow screen
 * loads a smaller candidate than src names, so a broken one is a broken image only some visitors see),
 * <source src>, <video src> and <video poster>. Nothing else is read: no CSS, no script, no icon <link>.
 * Each value is read with its character references decoded, as the browser uses it (attr). Links and images are
 * collected regardless of site, but runSmoke only ever fetches a same-site one and lists every other one as not
 * requested; page content alone must never be able to point this runner's own network access at an arbitrary
 * off-site destination (see runSmoke and fetchStatus). An off-site URL does not count toward MIN_EXPECTED_CHECKS
 * either, since it proves nothing about this site's own links. Pure. */
export function extractLinks(html, pageUrl) {
  const tags = startTagsIn(html);
  const named = (name) => tags.filter((t) => t.name === name);
  const links = [];
  for (const tag of named('a')) {
    const href = attrOf(tag, 'href');
    if (href && !href.startsWith('#') && isHttpUrl(href, pageUrl)) links.push(new URL(href, pageUrl).href);
  }
  const images = [];
  const addImage = (ref) => { if (ref && isHttpUrl(ref, pageUrl)) images.push(new URL(ref, pageUrl).href); };
  for (const name of ['img', 'source']) {
    for (const tag of named(name)) {
      addImage(attrOf(tag, 'src'));
      for (const candidate of srcsetUrls(attrOf(tag, 'srcset') ?? '')) addImage(candidate);
    }
  }
  for (const tag of named('video')) {
    addImage(attrOf(tag, 'src'));
    addImage(attrOf(tag, 'poster'));
  }
  return { links, images };
}

/** The page's title/description/OG/Twitter tags, or null for each one not present. Reads each <meta> tag's own
 * name/property and content attributes independently, so neither their order nor their quoting matters, and
 * ignores a tag inside a comment, a script body or another tag's attribute value, none of which is on the page;
 * the title is the first HTML <title>'s text, decoded (an SVG <title> labels a drawing, not the page). Pure. */
export function metaTags(html) {
  const tags = startTagsIn(html);
  const titleTag = tags.find((t) => t.name === 'title' && t.ns === 'html');
  const byNameOrProperty = new Map();
  for (const tag of tags.filter((t) => t.name === 'meta')) {
    const key = attrOf(tag, 'name') ?? attrOf(tag, 'property');
    const content = attrOf(tag, 'content');
    if (key && content !== null && !byNameOrProperty.has(key)) byNameOrProperty.set(key, content);
  }
  return {
    title: titleTag ? titleTag.text : null,
    description: byNameOrProperty.get('description') ?? null,
    ogTitle: byNameOrProperty.get('og:title') ?? null,
    ogImage: byNameOrProperty.get('og:image') ?? null,
    twitterCard: byNameOrProperty.get('twitter:card') ?? null,
  };
}

/** Fetches `url`, refusing to connect anywhere that is not same-site as `base` - the initial request and every
 * redirect hop alike. Follows redirects by hand (`redirect: 'manual'`) rather than letting fetch() follow them:
 * that would connect to the next hop before this function ever gets to look at where it points, so a same-site
 * page redirecting to a private or link-local address would already have been requested by the time anything
 * here could refuse it. Returns {status, ok, finalUrl, resp} once a same-site response stops redirecting; one
 * of two refusals, each also naming the URL and never requesting it: {..., outsideSite: true} if `url` itself
 * (hop 0) was never same-site - a construction problem, not a redirect, e.g. an entry resolved against a `base`
 * that lacks a trailing slash - or {..., offSite: true} if a later hop's redirect carried it off-site. */
async function fetchStatus(url, base) {
  let current = url;
  for (let hop = 0; hop < 10; hop++) {
    if (!isSameSite(current, base)) {
      return hop === 0
        ? { status: null, ok: false, finalUrl: current, outsideSite: true }
        : { status: null, ok: false, finalUrl: current, offSite: true };
    }
    let resp;
    try {
      resp = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    } catch (e) {
      return { status: null, ok: false, finalUrl: null, error: String(e) };
    }
    const location = resp.status >= 300 && resp.status < 400 ? resp.headers.get('location') : null;
    if (!location) return { status: resp.status, ok: resp.status >= 200 && resp.status < 300, finalUrl: current, resp };
    try {
      current = new URL(location, current).href;
    } catch {
      return { status: null, ok: false, finalUrl: null, error: 'bad redirect target' };
    }
  }
  return { status: null, ok: false, finalUrl: current, error: 'too many redirects' };
}

/** Describes why a fetchStatus result wasn't `ok`, in the shape that matches why it refused: a plain
 * status/error for a real failure, the off-site destination a redirect stopped at just short of requesting, or
 * - for a URL that was never same-site in the first place, not even on the initial request - that it was never
 * in scope to request at all. */
function fetchFailureMessage(r) {
  if (r.outsideSite) return `is outside the base's site, not requested`;
  if (r.offSite) return `redirects off-site to ${r.finalUrl}`;
  return r.error ?? `HTTP ${r.status}`;
}

/** Drops the unread body of a fetchStatus result whose status is all that is wanted (a linked page, an image, a
 * video file), so the check does not go on downloading it. Never throws. */
async function discardBody(r) {
  try { await r.resp?.body?.cancel(); } catch { /* nothing left to drop */ }
}

// Absent, or only HTML whitespace (a "&#32;" decodes to a space): a browser or card crawler shows nothing for it.
const isBlank = (value) => value === null || !/[^\t\n\f\r ]/.test(value);
const withoutTrailingSlash = (path) => path.endsWith('/') ? path.slice(0, -1) : path;
const withoutFragment = (url) => { const u = new URL(url); u.hash = ''; return u.href; };

/** If a same-site fetch landed on a different same-site page than requested, that is reported under `label`: a
 * visitor following (or a card preview loading) that URL would not land where the page told them they would,
 * even though the final answer is 200. Compares path AND query string, not path alone, so a redirect to the
 * same path with a different query (e.g. "?error=1") is still reported; a redirect that only adds or removes a
 * trailing slash is not (e.g. "/labs" -> "/labs/" is the normal, expected shape). fetchStatus never completes
 * with an off-site `finalUrl` - it refuses to connect to one - so there is no off-site case to check here.
 * Pushes onto `problems`; returns nothing. */
function checkRedirectTarget(label, requestedUrl, finalUrl, problems) {
  const requested = new URL(requestedUrl), final = new URL(finalUrl);
  const requestedKey = withoutTrailingSlash(requested.pathname) + requested.search;
  const finalKey = withoutTrailingSlash(final.pathname) + final.search;
  if (requestedKey !== finalKey) problems.push(`${label} redirects to a different page on the same site (${finalUrl}), not just a trailing slash`);
}

/** Checks one already-fetched OK response's OG/Twitter card, resolving and allowlisting og:image before
 * considering it. `pageUrl` only labels the problems; a relative og:image is resolved against `docUrl`, the URL
 * the HTML was actually served from (after any accepted redirect), the same as a browser or card crawler would.
 * An off-site og:image is noted in `notRequested` (and logged once) rather than fetched, for the same reason
 * fetchStatus itself refuses to connect off-site. Pushes onto `problems`; never throws. */
async function checkCard(pageUrl, docUrl, html, base, problems, notRequested, log) {
  const meta = metaTags(html);
  if (isBlank(meta.ogTitle)) problems.push(`${pageUrl}: missing og:title`);
  if (isBlank(meta.twitterCard)) problems.push(`${pageUrl}: missing twitter:card`);
  if (isBlank(meta.ogImage)) { problems.push(`${pageUrl}: missing og:image`); return; }
  if (!isHttpUrl(meta.ogImage, docUrl)) { problems.push(`${pageUrl}: og:image "${meta.ogImage}" is not an http(s) URL`); return; }
  const imgUrl = new URL(meta.ogImage, docUrl).href;
  // The URL parser drops surrounding whitespace and control characters, so a value such as "&#32;" or "#x" resolves
  // to the page itself, whose 200 would otherwise pass for a card image.
  if ([docUrl, pageUrl].some((u) => withoutFragment(u) === withoutFragment(imgUrl))) {
    problems.push(`${pageUrl}: og:image "${meta.ogImage}" resolves to the page itself, not to an image`); return;
  }
  if (!isSameSite(imgUrl, base)) {
    if (!notRequested.has(imgUrl)) { notRequested.add(imgUrl); log(`not requested (off-site): ${imgUrl}`); }
    return;
  }
  const img = await fetchStatus(imgUrl, base);
  await discardBody(img);
  if (!img.ok) { problems.push(`${pageUrl}: og:image ${imgUrl}: ${fetchFailureMessage(img)}`); return; }
  checkRedirectTarget(`${pageUrl}: og:image ${imgUrl}`, imgUrl, img.finalUrl, problems);
}

/** Runs the live check against `base`, logging progress with `log`. Returns the list of problems found (empty = pass). */
export async function runSmoke(base = DEFAULT_BASE, log = console.log) {
  const invalidBase = invalidBaseUrlReason(base);
  if (invalidBase) { log(invalidBase); return [invalidBase]; }

  const problems = [];
  const checked = new Set();
  const sameSiteChecked = new Set();
  const notRequested = new Set();
  log(`Launch smoke check against ${base}\n`);

  for (const entry of ENTRY_PAGES) {
    const pageUrl = new URL(entry, base).href;
    const page = await fetchStatus(pageUrl, base);
    if (!page.ok) {
      const msg = fetchFailureMessage(page);
      problems.push(`${pageUrl}: ${msg}`); log(`FAIL ${pageUrl} -> ${msg}`); continue;
    }
    checkRedirectTarget(pageUrl, pageUrl, page.finalUrl, problems);
    // The body can still fail after a 200 header (a dropped connection, or the request timeout firing during a
    // slow read): that is this page's problem, reported under its URL, and the other pages are still checked.
    let html;
    try {
      html = await page.resp.text();
    } catch (e) {
      const msg = `body read failed (${String(e)})`;
      problems.push(`${pageUrl}: ${msg}`); log(`FAIL ${pageUrl} -> ${msg}`); continue;
    }
    log(`ok   ${pageUrl} (${page.status})`);

    const unread = unreadMarkup(html);
    if (unread) problems.push(`${pageUrl}: ${unread}, so a browser reads nothing after that point as markup`);
    const meta = metaTags(html);
    if (isBlank(meta.title)) problems.push(`${pageUrl}: missing <title>`);
    if (isBlank(meta.description)) problems.push(`${pageUrl}: missing meta description`);
    // Resolve the page's own references against where it was actually served from, not where it was asked for:
    // an accepted trailing-slash redirect ("labs/" -> "labs") moves every relative link one directory up, and a
    // visitor's browser follows them from there.
    await checkCard(pageUrl, page.finalUrl, html, base, problems, notRequested, log);

    const { links, images } = extractLinks(html, page.finalUrl);
    const sameSiteLinks = links.filter(u => isSameSite(u, base));
    const sameSiteImages = images.filter(u => isSameSite(u, base));
    // An off-site link or image the page names directly is never requested, but it is listed and counted, so the
    // summary's "off-site, not requested" figure covers every one of them, not only images.
    for (const u of [...links, ...images]) {
      if (isSameSite(u, base) || notRequested.has(u)) continue;
      notRequested.add(u);
      log(`not requested (off-site): ${u}`);
    }

    const toCheck = [...new Set([...sameSiteLinks, ...sameSiteImages])].filter(u => !checked.has(u));
    for (const u of toCheck) { checked.add(u); sameSiteChecked.add(withoutFragment(u)); }
    await Promise.all(toCheck.map(async (u) => {
      const r = await fetchStatus(u, base);
      await discardBody(r);
      if (!r.ok) { problems.push(`${pageUrl}: linked/embedded ${u}: ${fetchFailureMessage(r)}`); return; }
      checkRedirectTarget(`${pageUrl}: linked/embedded ${u}`, u, r.finalUrl, problems);
    }));
  }

  if (sameSiteChecked.size < MIN_EXPECTED_CHECKS) {
    problems.push(`only ${sameSiteChecked.size} same-site links/images were found across ${ENTRY_PAGES.length} pages (expected at least ${MIN_EXPECTED_CHECKS}) - the extraction itself may be broken, so a clean result here cannot be trusted`);
  }

  log(`\nChecked ${ENTRY_PAGES.length} entry pages and ${checked.size} linked/embedded URLs (${sameSiteChecked.size} distinct without their fragment; ${notRequested.size} off-site, not requested).`);
  if (problems.length) {
    log(`\n${problems.length} PROBLEM(S):`);
    for (const p of problems) log(' -', p);
  } else {
    log('\nPASS: no broken entry page, same-site link, image or OG card found.');
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = await runSmoke(process.argv[2] ?? DEFAULT_BASE);
  if (problems.length) process.exit(1);
}
