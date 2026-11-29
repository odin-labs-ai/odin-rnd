// A fast, read-only smoke check of the LIVE public site (not the build output scripts/check.mjs already covers).
// Fetches the pages a launch visitor is most likely to land on or follow to, checks each one loads, checks every
// internal link and image on those pages resolves, and checks the OG/Twitter card LinkedIn will preview. No
// browser, no write access, no secrets: plain fetch() against the public URL, runs on a GitHub-hosted runner.
//
//   node scripts/launch-smoke.mjs [base-url]   default base-url: https://odin-labs-ai.github.io/odin-rnd/
import { fileURLToPath } from 'node:url';

export const DEFAULT_BASE = 'https://odin-labs-ai.github.io/odin-rnd/';
// The pages a first-time, launch-day visitor is most likely to open directly or follow one link to.
export const ENTRY_PAGES = ['', 'labs/', 'experiments/', 'journal/', 'one-pager/', 'probe/', 'work-with-us/', 'partners/'];

export function originPrefix(base) {
  const u = new URL(base);
  return u.origin + u.pathname.replace(/\/$/, '');
}

/** Every internal-eligible link href and img src in `html`, resolved against `pageUrl`. Pure: no I/O. */
// Allowlist, not a denylist of schemes to skip: this only ever fetch()es what it resolves, so the one thing that
// matters is that the resolved URL is actually http(s) - a denylist of "dangerous" schemes (mailto:, javascript:,
// data:, ...) is exactly the incomplete-by-construction check CodeQL flags, and there is no reason to accept
// anything this check doesn't recognize as fetchable in the first place.
const isHttpUrl = (href, base) => { try { return /^https?:$/.test(new URL(href, base).protocol); } catch { return false; } };

export function extractLinks(html, pageUrl) {
  const links = [];
  for (const m of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
    const href = m[1];
    if (href && !href.startsWith('#') && isHttpUrl(href, pageUrl)) links.push(new URL(href, pageUrl).href);
  }
  const images = [];
  for (const m of html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)) {
    const src = m[1];
    if (src && isHttpUrl(src, pageUrl)) images.push(new URL(src, pageUrl).href);
  }
  return { links, images };
}

/** The page's title/description/OG/Twitter tags, or null for each one not present. Pure: no I/O. */
export function metaTags(html) {
  const get = (re) => re.exec(html)?.[1] ?? null;
  return {
    title: get(/<title>([^<]*)<\/title>/),
    description: get(/<meta name="description" content="([^"]*)"/),
    ogTitle: get(/<meta property="og:title" content="([^"]*)"/),
    ogImage: get(/<meta property="og:image" content="([^"]*)"/),
    twitterCard: get(/<meta name="twitter:card" content="([^"]*)"/),
  };
}

async function fetchStatus(url) {
  try {
    const resp = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
    return { status: resp.status, ok: resp.ok, resp };
  } catch (e) {
    return { status: null, ok: false, error: String(e) };
  }
}

/** Runs the live check against `base`, logging progress with `log`. Returns the list of problems found (empty = pass). */
export async function runSmoke(base = DEFAULT_BASE, log = console.log) {
  const origin = originPrefix(base);
  const problems = [];
  const checked = new Set();
  log(`Launch smoke check against ${base}\n`);

  for (const entry of ENTRY_PAGES) {
    const pageUrl = base + entry;
    const { status, ok, resp, error } = await fetchStatus(pageUrl);
    if (!ok) { problems.push(`${pageUrl}: ${error ?? `HTTP ${status}`}`); log(`FAIL ${pageUrl} -> ${error ?? status}`); continue; }
    const html = await resp.text();
    log(`ok   ${pageUrl} (${status})`);

    const meta = metaTags(html);
    if (!meta.title) problems.push(`${pageUrl}: missing <title>`);
    if (!meta.description) problems.push(`${pageUrl}: missing meta description`);

    const { links, images } = extractLinks(html, pageUrl);
    const internal = links.filter(u => u.startsWith(origin) && !checked.has(u));
    const toCheck = [...new Set([...internal, ...images.filter(u => !checked.has(u))])];
    await Promise.all(toCheck.map(async (u) => {
      checked.add(u);
      const r = await fetchStatus(u);
      if (!r.ok) problems.push(`${pageUrl}: linked/embedded ${u} -> ${r.error ?? r.status}`);
    }));
  }

  // The OG/Twitter card: what LinkedIn will preview on launch day.
  const home = await fetchStatus(base);
  if (home.ok) {
    const meta = metaTags(await home.resp.text());
    if (!meta.ogImage) problems.push('home: missing og:image');
    else {
      const img = await fetchStatus(meta.ogImage);
      if (!img.ok) problems.push(`home: og:image ${meta.ogImage} -> ${img.error ?? img.status}`);
    }
    if (!meta.ogTitle) problems.push('home: missing og:title');
    if (!meta.twitterCard) problems.push('home: missing twitter:card');
  }

  log(`\nChecked ${ENTRY_PAGES.length} entry pages and ${checked.size} linked/embedded URLs.`);
  if (problems.length) {
    log(`\n${problems.length} PROBLEM(S):`);
    for (const p of problems) log(' -', p);
  } else {
    log('\nPASS: no broken entry page, internal link, image or OG card found.');
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = await runSmoke(process.argv[2] ?? DEFAULT_BASE);
  if (problems.length) process.exit(1);
}
