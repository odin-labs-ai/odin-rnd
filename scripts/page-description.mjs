// Search results and link unfurlers cut a meta description at about 160 characters, mid-sentence. The live audit of
// 28 Nov 2026 (RND-LIVE-02) found nine pages at 349 to 519 characters; a clean build had 46 pages above 160. The
// committed pages keep their full descriptions (each is its generator's pinned render, and Find and the site index
// read the full text from the built page); this dist-only pass shortens the <meta name="description"> of a built page
// that is longer than the limit, from the same text, never typed per page:
//   1. the leading site label ("Field notes from Odin R&D." / "Odin R&D.") is dropped: the <title> already names the
//      site, and the site index drops the same label from a note's summary (noteSummary in scripts/site-index.mjs);
//   2. the text is kept up to the last sentence end the pass reads (SENTENCE_END) that fits;
//   3. if that comes to fewer than DESCRIPTION_MIN characters (no sentence end fits early enough), the text is cut
//      at the last clause boundary (", ", "; ", ": ", a dash), else the last word boundary, and marked with "…".
// Only the search snippet is shortened. The pass runs after the Open Graph pass, so og:description (what a shared link
// shows, derived from the full description where a page authors none; lab cards are drawn from it and pinned) and
// twitter:description keep the full text, with every limit a result page states in its later sentences. A search
// engine cuts a long snippet anyway; this cut is where the pass reads a sentence end (. ? ! before a capital or digit,
// see SENTENCE_END) when the text up to it gives at least DESCRIPTION_MIN characters, else at a clause or word (one
// unbroken token is cut at the limit).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { escapeHtml, fragmentText } from './site-chrome.mjs';

export const DESCRIPTION_LIMIT = 160;
export const DESCRIPTION_MIN = 80;
const SITE_LABEL = /^(?:Field notes from )?Odin R&D\.\s+/;
// A sentence ends at . ? or ! (closing quotes or brackets may follow) before a space and a capital, digit or opener.
// Not told apart: a period closing an abbreviation ("U.S.", "e.g.") before a capital also reads as a sentence end, so a
// cut can land there. Out of scope for the repo's descriptions: a full build at 634f05b had 65 descriptions, 0 ending
// on one.
const SENTENCE_END = /[.?!][”’")\]]*(?=\s+[A-Z0-9“‘"(\[])/g;
const CLAUSE_BREAKS = [', ', '; ', ': ', ' — ', ' – '];
const DESCRIPTION = /<meta name="description" content="([^"]*)">/g;
// A meta tag named description that DESCRIPTION does not read (content before name, or closed with "/>") fails the
// build rather than escape the shortening. A raw ">" inside an earlier attribute value of that tag would hide it here;
// the build refuses one in any meta tag (scripts/page-shapes.mjs).
const ANY_DESCRIPTION = /<meta\b[^>]*\bname\s*=\s*["']?description(?=["'\s/>])/gi;

/** The plain-text description, shortened to at most `limit` characters by the rules above; unchanged if it fits. */
export function trimDescription(text, limit = DESCRIPTION_LIMIT, min = DESCRIPTION_MIN) {
  if (!(Number.isInteger(limit) && Number.isInteger(min) && min > 0 && min < limit)) throw new Error('Description: limit and min must be integers, 0 < min < limit');
  const full = String(text).replace(/\s+/g, ' ').trim();
  if (full.length <= limit) return full;
  const body = full.replace(SITE_LABEL, '');
  if (body.length <= limit) return body;
  let sentences = '';
  for (const m of body.matchAll(SENTENCE_END)) {
    const end = m.index + m[0].length;
    if (end > limit) break;
    sentences = body.slice(0, end);
  }
  if (sentences.length >= min) return sentences;
  const room = body.slice(0, limit - 1); // one character is left for the "…"
  const clause = Math.max(...CLAUSE_BREAKS.map(b => room.lastIndexOf(b)));
  const word = room.lastIndexOf(' ');
  const cut = clause >= min ? clause : word >= min ? word : limit - 1;
  return body.slice(0, cut).replace(/[\s,;:—–-]+$/, '') + '…';
}

/** The page with its meta description shortened (escaped again), or the page unchanged when it has none or it fits. */
export function trimPageDescription(html, label = 'page', limit = DESCRIPTION_LIMIT) {
  // Input contract: the head as this repo's build writes it, where the first '</head>' is the real one. A '</head>'
  // before the meta tag would hide the tag from this pass: the build refuses one inside a comment
  // (scripts/page-shapes.mjs); one inside a script is not checked.
  const head = html.slice(0, html.indexOf('</head>'));
  const found = [...head.matchAll(DESCRIPTION)];
  if (found.length > 1) throw new Error(`Description: ${label} has ${found.length} meta descriptions`);
  const all = (head.match(ANY_DESCRIPTION) || []).length;
  if (all > found.length) throw new Error(`Description: ${label} has an unrecognised meta description form (write <meta name="description" content="…">)`);
  if (!found.length) return { html, before: null, after: null };
  const before = fragmentText(found[0][1]);
  if (before.length <= limit) return { html, before, after: before };
  const after = trimDescription(before, limit);
  const tag = `<meta name="description" content="${escapeHtml(after)}">`;
  return { html: html.slice(0, found[0].index) + tag + html.slice(found[0].index + found[0][0].length), before, after };
}

const htmlFiles = directory => readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? htmlFiles(join(directory, entry.name)) : entry.name.endsWith('.html') ? [join(directory, entry.name)] : []);

/** Every built page: shorten long descriptions; refuse a shortening that makes two pages' descriptions the same. */
export function trimDescriptionsToDist({ distDir, limit = DESCRIPTION_LIMIT }) {
  const pages = htmlFiles(distDir).sort().map(file => ({ file, label: relative(distDir, file).split(sep).join('/'), source: readFileSync(file, 'utf8') }));
  const results = pages.map(p => ({ ...p, ...trimPageDescription(p.source, p.label, limit) }));
  const seen = new Map();
  for (const r of results) {
    if (r.after === null) continue;
    const other = seen.get(r.after);
    if (other && other.before !== r.before) throw new Error(`Description: shortening made ${r.label} and ${other.label} the same: "${r.after}"`);
    seen.set(r.after, r);
  }
  const changed = results.filter(r => r.html !== r.source);
  for (const r of changed) writeFileSync(r.file, r.html);
  return changed.map(({ label, before, after }) => ({ page: label, before, after }));
}
