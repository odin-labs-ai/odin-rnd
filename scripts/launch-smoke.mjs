// A fast, read-only smoke check of the LIVE public site (not the build output scripts/check.mjs already covers).
// Fetches the pages a launch visitor is most likely to land on or follow to, checks each one loads, checks every
// same-site link and image on those pages resolves, and checks each page's own OG/Twitter card (what a
// link-sharing preview would show). No browser, no write access, no secrets: plain fetch() against the public
// URL, runs on a GitHub-hosted runner.
//
//   node scripts/launch-smoke.mjs [base-url]   default base-url: https://odin-labs-ai.github.io/odin-rnd/
import { fileURLToPath } from 'node:url';

export const DEFAULT_BASE = 'https://odin-labs-ai.github.io/odin-rnd/';
// The pages a first-time, launch-day visitor is most likely to open directly or follow one link to.
export const ENTRY_PAGES = ['', 'labs/', 'experiments/', 'journal/', 'one-pager/', 'probe/', 'work-with-us/', 'partners/'];
// A floor, not a target: if a run finds fewer same-site links+images than this across all 8 pages, the
// extraction itself is almost certainly broken (a changed markup shape, an empty response, ...) and the run
// must not report PASS just because nothing it looked at happened to be broken - it looked at nothing. Counts
// same-site URLs only: an off-site image (allowed, see extractLinks below) proves nothing about whether this
// site's own links still work, so it must not be able to satisfy this floor on its own.
export const MIN_EXPECTED_CHECKS = 20;

function isPrivateOrLinkLocalHost(hostname) {
  // URL#hostname keeps the brackets around an IPv6 literal ("[::1]"); strip them before matching.
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '0.0.0.0' || h === '::' || h === '::1') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (v4) {
    const a = Number(v4[1]), b = Number(v4[2]);
    // loopback, "this" network, RFC1918 private ranges, and link-local (169.254.0.0/16, which includes every
    // cloud provider's instance-metadata endpoint, e.g. 169.254.169.254).
    return a === 127 || a === 0 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (h.startsWith('::ffff:')) return isPrivateOrLinkLocalHost(h.slice('::ffff:'.length));
  return /^fe80:/.test(h) || /^f[cd][0-9a-f]{2}:/.test(h); // IPv6 link-local and unique-local (fc00::/7)
}

/** null if `base` is a usable http(s) URL that is not a loopback/private/link-local address (the classic SSRF
 * targets, including cloud metadata endpoints); otherwise the reason it was refused. Pure: no I/O, no DNS. */
export function invalidBaseUrlReason(base) {
  let u;
  try { u = new URL(base); } catch { return `"${base}" is not a valid URL`; }
  if (!/^https?:$/.test(u.protocol)) return `"${base}" is not an http(s) URL`;
  if (isPrivateOrLinkLocalHost(u.hostname)) return `"${base}" resolves to a loopback, private or link-local host - refused`;
  return null;
}

// Allowlist, not a denylist of schemes to skip: this only ever fetch()es what it resolves, so the one thing that
// matters is that the resolved URL is actually http(s) - a denylist of "dangerous" schemes (mailto:, javascript:,
// data:, ...) is exactly the incomplete-by-construction check CodeQL flags, and there is no reason to accept
// anything this check doesn't recognize as fetchable in the first place.
const isHttpUrl = (href, base) => { try { return /^https?:$/.test(new URL(href, base).protocol); } catch { return false; } };

// Same origin AND the same path prefix as `base` (not a raw string prefix of the URL, which a sibling path like
// ".../odin-rnd-other/" would also match): a GitHub Pages *organization* origin can host more than one project
// under different top-level path segments, so origin equality alone is not "the same site" either.
export function isSameSite(url, base) {
  try {
    const u = new URL(url), b = new URL(base);
    if (u.origin !== b.origin) return false;
    const prefix = b.pathname.replace(/\/$/, '');
    return u.pathname === prefix || u.pathname.startsWith(prefix + '/');
  } catch { return false; }
}

/** The value of attribute `name` on tag text `tag`, in any of the three HTML quoting forms, in any attribute
 * order. Returns null if the attribute is absent. Pure: no I/O. */
export function attr(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

/** Every http(s) link href and img src in `html`, resolved against `pageUrl`, in any HTML quoting form. Images
 * are not restricted to the same site: a broken image a page embeds from elsewhere is still a visible bug for a
 * visitor, whatever it is hosted on, so it is worth fetching too - it just does not count toward
 * MIN_EXPECTED_CHECKS (see runSmoke), since an off-site image proves nothing about this site's own links. Pure. */
export function extractLinks(html, pageUrl) {
  const links = [];
  for (const m of html.matchAll(/<a\b[^>]*>/g)) {
    const href = attr(m[0], 'href');
    if (href && !href.startsWith('#') && isHttpUrl(href, pageUrl)) links.push(new URL(href, pageUrl).href);
  }
  const images = [];
  for (const m of html.matchAll(/<img\b[^>]*>/g)) {
    const src = attr(m[0], 'src');
    if (src && isHttpUrl(src, pageUrl)) images.push(new URL(src, pageUrl).href);
  }
  return { links, images };
}

/** The page's title/description/OG/Twitter tags, or null for each one not present. Reads each <meta> tag's own
 * name/property and content attributes independently, so neither their order nor their quoting matters. Pure. */
export function metaTags(html) {
  const titleMatch = /<title>([^<]*)<\/title>/.exec(html);
  const byNameOrProperty = new Map();
  for (const m of html.matchAll(/<meta\b[^>]*>/g)) {
    const key = attr(m[0], 'name') ?? attr(m[0], 'property');
    const content = attr(m[0], 'content');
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

async function fetchStatus(url) {
  try {
    const resp = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
    return { status: resp.status, ok: resp.ok, finalUrl: resp.url, resp };
  } catch (e) {
    return { status: null, ok: false, finalUrl: null, error: String(e) };
  }
}

/** If `requestedUrl` is same-site but a redirect carried it off-site, that is reported under `label`: a visitor
 * following (or a card preview loading) that URL would not land where the page told them they would, even
 * though the final answer is 200. Pushes onto `problems`; returns nothing. */
function checkOffSiteRedirect(label, requestedUrl, finalUrl, base, problems) {
  if (finalUrl && isSameSite(requestedUrl, base) && !isSameSite(finalUrl, base)) {
    problems.push(`${label} redirects off-site to ${finalUrl}`);
  }
}

/** Checks one already-fetched OK response's OG/Twitter card, resolving and allowlisting og:image before
 * fetching it. Pushes onto `problems`; never throws. */
async function checkCard(pageUrl, html, base, problems) {
  const meta = metaTags(html);
  if (!meta.ogTitle) problems.push(`${pageUrl}: missing og:title`);
  if (!meta.twitterCard) problems.push(`${pageUrl}: missing twitter:card`);
  if (!meta.ogImage) { problems.push(`${pageUrl}: missing og:image`); return; }
  if (!isHttpUrl(meta.ogImage, pageUrl)) { problems.push(`${pageUrl}: og:image "${meta.ogImage}" is not an http(s) URL`); return; }
  const imgUrl = new URL(meta.ogImage, pageUrl).href;
  const img = await fetchStatus(imgUrl);
  if (!img.ok) { problems.push(`${pageUrl}: og:image ${imgUrl} -> ${img.error ?? img.status}`); return; }
  checkOffSiteRedirect(`${pageUrl}: og:image ${imgUrl}`, imgUrl, img.finalUrl, base, problems);
}

/** Runs the live check against `base`, logging progress with `log`. Returns the list of problems found (empty = pass). */
export async function runSmoke(base = DEFAULT_BASE, log = console.log) {
  const invalidBase = invalidBaseUrlReason(base);
  if (invalidBase) { log(invalidBase); return [invalidBase]; }

  const problems = [];
  const checked = new Set();
  const sameSiteChecked = new Set();
  log(`Launch smoke check against ${base}\n`);

  for (const entry of ENTRY_PAGES) {
    const pageUrl = base + entry;
    const { status, ok, resp, error, finalUrl } = await fetchStatus(pageUrl);
    if (!ok) { problems.push(`${pageUrl}: ${error ?? `HTTP ${status}`}`); log(`FAIL ${pageUrl} -> ${error ?? status}`); continue; }
    checkOffSiteRedirect(pageUrl, pageUrl, finalUrl, base, problems);
    const html = await resp.text();
    log(`ok   ${pageUrl} (${status})`);

    const meta = metaTags(html);
    if (!meta.title) problems.push(`${pageUrl}: missing <title>`);
    if (!meta.description) problems.push(`${pageUrl}: missing meta description`);
    await checkCard(pageUrl, html, base, problems);

    const { links, images } = extractLinks(html, pageUrl);
    const sameSite = links.filter(u => isSameSite(u, base));
    const toCheck = [...new Set([...sameSite, ...images])].filter(u => !checked.has(u));
    for (const u of toCheck) { checked.add(u); if (isSameSite(u, base)) sameSiteChecked.add(u); }
    await Promise.all(toCheck.map(async (u) => {
      const r = await fetchStatus(u);
      if (!r.ok) { problems.push(`${pageUrl}: linked/embedded ${u} -> ${r.error ?? r.status}`); return; }
      checkOffSiteRedirect(`${pageUrl}: linked ${u}`, u, r.finalUrl, base, problems);
    }));
  }

  if (sameSiteChecked.size < MIN_EXPECTED_CHECKS) {
    problems.push(`only ${sameSiteChecked.size} same-site links/images were found across ${ENTRY_PAGES.length} pages (expected at least ${MIN_EXPECTED_CHECKS}) - the extraction itself may be broken, so a clean result here cannot be trusted`);
  }

  log(`\nChecked ${ENTRY_PAGES.length} entry pages and ${checked.size} linked/embedded URLs (${sameSiteChecked.size} same-site).`);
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
