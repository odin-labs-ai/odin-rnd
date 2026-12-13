// A fast, read-only smoke check of the LIVE public site (not the build output scripts/check.mjs already covers).
// Fetches the pages a launch visitor is most likely to land on or follow to, checks each one loads, checks every
// same-site URL those pages reference through <a href>, <img src>/<img srcset>, <source src>/<source srcset> and
// <video src>/<video poster> resolves, and checks each page's own OG/Twitter card (what a link-sharing preview
// would show). It does not read CSS, scripts or icons. No browser, no write access, no secrets: plain fetch()
// against the public URL, runs on a GitHub-hosted runner.
//
//   node scripts/launch-smoke.mjs [base-url]   default base-url: https://research.odin-labs.ai/
import { fileURLToPath } from 'node:url';

// The site's public address. The old GitHub Pages project URL answers every page with a 301 to this host, so it
// is not a second place to check: pointing this script at it would only test that redirect, and is refused below.
export const DEFAULT_BASE = 'https://research.odin-labs.ai/';
// The pages a first-time, launch-day visitor is most likely to open directly or follow one link to.
export const ENTRY_PAGES = ['', 'labs/', 'experiments/', 'journal/', 'one-pager/', 'probe/', 'work-with-us/', 'partners/'];
// A floor, not a target: if a run finds fewer same-site links+images than this across all 8 pages, the
// extraction itself is almost certainly broken (a changed markup shape, an empty response, ...) and the run
// must not report PASS just because nothing it looked at happened to be broken - it looked at nothing. Counts
// same-site URLs only: an off-site image (collected by extractLinks, but never fetched - see runSmoke) proves
// nothing about whether this site's own links still work, so it must not be able to satisfy this floor on its own.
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

/** The value of attribute `name` on tag text `tag`, in any of the three HTML quoting forms, in any attribute
 * order. Returns null if the attribute is absent. Walks the tag's attributes one by one (name, then an optional
 * quoted or unquoted value) and compares whole names, case-insensitively, rather than searching the tag text for
 * "name=": a search also matches the tail of a longer name ("data-href" for "href", "data-content" for
 * "content") and text inside another attribute's quoted value (title="x href=ok"), either of which would read
 * a value the browser never uses. If a name repeats, the first one wins, as it does in a browser. A
 * valueless attribute reads as "". Pure: no I/O. */
export function attr(tag, name) {
  const want = name.toLowerCase();
  // The name and unquoted-value character classes follow the HTML tokenizer: a name runs to whitespace, "/",
  // ">" or "=" (a leading "=" included); an unquoted value runs to whitespace or ">" and never starts with a
  // quote (a quote there opens a quoted value, so one with no closing quote is not read as a value at all).
  const attrs = /[\s/]*([^\s/>][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'][^\s>]*)))?/gy;
  const open = /^<[^\s/>]+/.exec(tag);
  if (!open) return null;
  attrs.lastIndex = open[0].length;
  for (let m; (m = attrs.exec(tag)) !== null;) {
    if (m[1].toLowerCase() === want) return m[2] ?? m[3] ?? m[4] ?? '';
  }
  return null;
}

/** `html` with its comments removed: a browser renders nothing inside one, so a tag there is not on the page and
 * must not be read as a link, an image or a card tag. A comment ends at the first "-->" (or "--!>"), "<!-->" and
 * "<!--->" are empty comments, and one that never ends runs to the end of the document - all as the HTML
 * tokenizer has it. Limit: "<!--" inside a <script> or <style> body is not a comment to a browser, but is
 * treated as one here; the site's pages carry none, and a live run's count would drop if one appeared. Pure. */
const withoutComments = (html) => html.replace(/<!--(?:-?>|[\s\S]*?(?:--!?>|$))/g, '');

/** The full text of every <`name`> start tag in `html` outside comments. The tag name matches in any case, and a
 * ">" inside a quoted attribute value does not end the tag (title="3 > 2" is one attribute, as in a browser). A
 * tag with a quote that never closes matches nothing here rather than being cut short at a guessed end. Pure. */
function startTags(html, name) {
  const tag = new RegExp(`<${name}\\b(?:[^>"']|"[^"]*"|'[^']*')*>`, 'gi');
  return Array.from(withoutComments(html).matchAll(tag), (m) => m[0]);
}

/** The URLs in a srcset attribute value, in order, following the HTML "parse a srcset attribute" steps: each
 * candidate's URL is a run of non-whitespace characters, so a URL may itself contain a comma; trailing commas
 * end a candidate with no descriptors; otherwise the descriptors ("800w", "2x") run to the next comma outside
 * parentheses. Splitting on every comma instead would cut a comma-bearing URL into pieces that do not exist and
 * report them as broken. Pure. */
export function srcsetUrls(srcset) {
  const urls = [];
  let i = 0;
  while (i < srcset.length) {
    while (i < srcset.length && /[\s,]/.test(srcset[i])) i++;
    const start = i;
    while (i < srcset.length && !/\s/.test(srcset[i])) i++;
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
 * Images are collected regardless of site - a broken image a page embeds from elsewhere is still a visible bug
 * for a visitor - but runSmoke only ever fetches a same-site one; page content alone must never be able to
 * point this runner's own network access at an arbitrary off-site destination (see runSmoke and fetchStatus).
 * An off-site image does not count toward MIN_EXPECTED_CHECKS either, since it proves nothing about this site's
 * own links. Pure. */
export function extractLinks(html, pageUrl) {
  const links = [];
  for (const tag of startTags(html, 'a')) {
    const href = attr(tag, 'href');
    if (href && !href.startsWith('#') && isHttpUrl(href, pageUrl)) links.push(new URL(href, pageUrl).href);
  }
  const images = [];
  const addImage = (ref) => { if (ref && isHttpUrl(ref, pageUrl)) images.push(new URL(ref, pageUrl).href); };
  for (const name of ['img', 'source']) {
    for (const tag of startTags(html, name)) {
      addImage(attr(tag, 'src'));
      for (const candidate of srcsetUrls(attr(tag, 'srcset') ?? '')) addImage(candidate);
    }
  }
  for (const tag of startTags(html, 'video')) {
    addImage(attr(tag, 'src'));
    addImage(attr(tag, 'poster'));
  }
  return { links, images };
}

/** The page's title/description/OG/Twitter tags, or null for each one not present. Reads each <meta> tag's own
 * name/property and content attributes independently, so neither their order nor their quoting matters, and
 * ignores a tag inside a comment, which is not on the page. Pure. */
export function metaTags(html) {
  const titleMatch = /<title\b[^>]*>([^<]*)<\/title>/i.exec(withoutComments(html));
  const byNameOrProperty = new Map();
  for (const tag of startTags(html, 'meta')) {
    const key = attr(tag, 'name') ?? attr(tag, 'property');
    const content = attr(tag, 'content');
    if (key && content !== null && !byNameOrProperty.has(key)) byNameOrProperty.set(key, content);
  }
  return {
    title: titleMatch ? titleMatch[1] : null,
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
  if (!meta.ogTitle) problems.push(`${pageUrl}: missing og:title`);
  if (!meta.twitterCard) problems.push(`${pageUrl}: missing twitter:card`);
  if (!meta.ogImage) { problems.push(`${pageUrl}: missing og:image`); return; }
  if (!isHttpUrl(meta.ogImage, docUrl)) { problems.push(`${pageUrl}: og:image "${meta.ogImage}" is not an http(s) URL`); return; }
  const imgUrl = new URL(meta.ogImage, docUrl).href;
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

    const meta = metaTags(html);
    if (!meta.title) problems.push(`${pageUrl}: missing <title>`);
    if (!meta.description) problems.push(`${pageUrl}: missing meta description`);
    // Resolve the page's own references against where it was actually served from, not where it was asked for:
    // an accepted trailing-slash redirect ("labs/" -> "labs") moves every relative link one directory up, and a
    // visitor's browser follows them from there.
    await checkCard(pageUrl, page.finalUrl, html, base, problems, notRequested, log);

    const { links, images } = extractLinks(html, page.finalUrl);
    const sameSiteLinks = links.filter(u => isSameSite(u, base));
    const sameSiteImages = images.filter(u => isSameSite(u, base));
    for (const u of images) {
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
