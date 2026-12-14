// Record pages (mission rnd-site-ux-nav-1101, wave 4; audit 2026-11-01 finding 13). Two experiments on the home ledger
// have no field note yet, so their ledger row links the raw record: EXP 015 its JSON copy on this site, EXP 010 its
// JSON file on GitHub. Find and the related links used to send a visitor to the same raw file (or, for EXP 010, back
// to the home ledger). This module renders, into dist/records/<slug>/index.html, a readable page for every ledger entry
// whose link is a JSON record, and returns the map the site index uses to point those items at it.
//
// The page renders fields of the record as written; it never paraphrases a claim. Only an allowlist of plain-text
// fields is read (RECORD_FIELDS): no URL, file list or source list of a record is ever rendered, so a record that cites
// another repository (EXP 010 cites two upstream projects, which scripts/check.mjs refuses on a built page) adds no
// link here. The page links the record itself: on GitHub, and on this site when the site carries a byte-identical
// copy. The home ledger (site/index.html, frozen) keeps its own links.
//
// The page links no stylesheet of the chrome itself: it is rendered before scripts/site-chrome.mjs injectChrome, which
// links assets/chrome.css (the .record-* rules and the header's aria-current underline) on every built page, once.
//
// Every function is string in, string out except renderRecordPages and notesNaming, which read and write files. It fails closed:
// a record it cannot read, an id or title that differs from the ledger's, a slug that is not plain, or a page that
// already exists stops the build.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerEntries } from './experiment-ledger.mjs';
import { SITE_ORIGIN, canonicalHeader } from './site-header.mjs';
import { escapeHtml, fragmentText } from './site-chrome.mjs';

export const RECORDS_DIR = 'records';
const REPO_BLOB = 'https://github.com/odin-labs-ai/odin-rnd/blob/main/';
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const escape = escapeHtml;

/**
 * The fields a record page shows, in order, each as [label, path into the record]. Plain text only; nothing else in a
 * record is read. A field the record lacks is left out, never filled in.
 */
export const RECORD_FIELDS = Object.freeze([
  ['Status in the record', ['experiment', 'statusText']],
  ['Written on', ['experiment', 'authoredOn']],
  ['Counting window opens (UTC)', ['window', 'from']],
  ['Counting window closes (UTC)', ['window', 'to']],
  ['Summary, as the record states it', ['experiment', 'summary']],
  ['Note, as the record states it', ['experiment', 'note']],
]);

/** Whether a ledger href names a JSON record (on this site, or a file of this repository on GitHub). */
export const isRecordHref = href => typeof href === 'string' && /\.json(?:#.*)?$/.test(href);

/**
 * Where a ledger entry's record lives: { repoPath?, sitePath? }. `data/<slug>/<file>.json` is the site's copy;
 * `https://github.com/odin-labs-ai/odin-rnd/blob/main/<path>.json` a file of this repository. Anything else throws.
 */
export function recordLocation(href) {
  if (!isRecordHref(href)) throw new Error(`Record pages: "${href}" is not a JSON record`);
  if (href.startsWith(REPO_BLOB)) {
    const repoPath = href.slice(REPO_BLOB.length);
    if (!/^experiments\/[a-z0-9-]+\/[a-z0-9./-]+\.json$/.test(repoPath) || repoPath.includes('..')) throw new Error(`Record pages: "${href}" is not an experiment record of this repository`);
    return { repoPath };
  }
  if (/^data\/[a-z0-9-]+\/[a-z0-9-]+\.json$/.test(href)) return { sitePath: href };
  throw new Error(`Record pages: "${href}" is neither a record on this site nor one of this repository`);
}

/** The record page of a raw record link: 'records/<slug>/', the slug being the experiment folder the link names. */
export function recordPageHref(href) {
  const { repoPath, sitePath } = recordLocation(href);
  const slug = (sitePath ?? repoPath).split('/')[1];
  if (!SLUG.test(slug)) throw new Error(`Record pages: "${href}" names no plain experiment slug`);
  return `${RECORDS_DIR}/${slug}/`;
}

const at = (record, path) => path.reduce((value, key) => (value && typeof value === 'object' ? value[key] : undefined), record);

/** The [label, text] rows of RECORD_FIELDS the record has, as plain strings. */
export function recordRows(record) {
  return RECORD_FIELDS.map(([label, path]) => [label, at(record, path)]).filter(([, value]) => typeof value === 'string' && value.trim() !== '');
}

const footer = up => `<footer class="site-footer"><a class="footer-brand" href="${up}" aria-label="Odin Labs R&amp;D home"><img src="${up}assets/odin-logo.svg" width="29" height="32" alt=""><span class="brand-name">Odin<strong>Labs</strong></span><span class="brand-rnd">R&amp;D</span></a><div><a href="https://odin-labs.ai/contact/">Contact Odin</a><a href="https://odin-labs.ai/">Odin Labs</a><a href="https://odin-labs-ai.github.io/open-docs/#learn">Open Docs</a><a href="https://github.com/odin-labs-ai/odin-rnd">Source</a></div></footer>`;

/**
 * The record page for one ledger entry. `entry` is a ledgerEntries() row; `record` the parsed JSON; `bytes` its file;
 * `links` { github?, site? } (site relative to the site root). Two levels down: records/<slug>/index.html.
 */
export function renderRecordPage({ entry, slug, record, bytes, links, notes = [], amendments = [] }) {
  if (!SLUG.test(slug ?? '')) throw new Error(`Record pages: "${slug}" is not a plain slug`);
  if (record?.experiment?.id !== entry.id) throw new Error(`Record pages: the record for ${entry.id} names ${record?.experiment?.id}`);
  if (record.experiment.title !== entry.title) throw new Error(`Record pages: the record for ${entry.id} is titled "${record.experiment.title}", the ledger "${entry.title}"`);
  if (!links.github && !links.site) throw new Error(`Record pages: ${entry.id} has no link to its record`);
  const up = '../../';
  const canonical = `${SITE_ORIGIN}${RECORDS_DIR}/${slug}/`;
  const title = `${entry.id}: ${entry.title}`;
  const description = `The published record of ${entry.id} (${entry.title}): its fields as written, and the file itself.`;
  const rows = [['Experiment', entry.id], ['On the experiment ledger', entry.stage], ['Ledger status', entry.status], ...recordRows(record)];
  const list = rows.map(([label, value]) => `<div class="record-field"><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`).join('');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const fileLinks = [
    links.github ? `<li><a href="${escape(links.github)}">The record on GitHub <span aria-hidden="true">↗</span></a></li>` : '',
    links.site ? `<li><a href="${up}${escape(links.site)}">The same file on this site (JSON)</a></li>` : '',
  ].join('');
  // Amendments published beside the record (data/<slug>/amendment-NN.json): each one's own title and date, as written,
  // and the file. The frozen record does not name its amendments, so without this list the page would show only the
  // record's original status (EXP 015: "not yet run") and not that a dated amendment withholds its results.
  const amendmentList = amendments.map(a => `<li><a href="${up}${escape(a.href)}">${escape(a.label)} (JSON)</a>${a.date ? `, dated ${escape(a.date)}` : ''}${a.title ? `: ${escape(a.title)}${/[.!?]$/.test(a.title) ? '' : '.'}` : ''}</li>`).join('');
  const amendmentSection = amendments.length ? `
      <h2 id="record-amendments-title">${amendments.length === 1 ? 'Its amendment' : 'Its amendments'}</h2>
      <p>Published after the record, each dated. The record itself is unchanged; an amendment states what it changes.</p>
      <ul class="record-links">${amendmentList}</ul>` : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#102b22">
  <title>${escape(title)} — Odin R&amp;D</title>
  <meta name="description" content="${escape(description)}">
  <meta property="og:title" content="${escape(title)} — Odin R&amp;D">
  <meta property="og:description" content="${escape(description)}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${canonical}">
  <link rel="canonical" href="${canonical}">
  <link rel="icon" href="${up}assets/favicon.svg" type="image/svg+xml">
  <link rel="preload" href="${up}assets/fonts/SpaceGrotesk-Variable.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="${up}assets/style.css">
  <link rel="stylesheet" href="${up}assets/company.css">
</head>
<body class="company-page">
  <a class="skip" href="#main">Skip to content</a>
  ${canonicalHeader(up, 'experiments')}
  <main id="main"><nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="${up}">Home</a></li><li><a href="${up}experiments/">Experiments</a></li><li aria-current="page">${escape(entry.id)} record</li></ol></nav>
    <section class="company-hero company-width record-hero" aria-labelledby="record-title">
      <div>
        <span class="technical">${escape(entry.id)} · PUBLISHED RECORD</span>
        <h1 id="record-title">${escape(entry.title)}</h1>
        <p class="company-lead">${notes.length ? `Its field ${notes.length === 1 ? 'note' : 'notes'}: ${notes.map(n => `<a href="${up}${escape(n.href)}">${escape(n.title)}</a>`).join(', ')}.` : 'This experiment has no field note yet.'} Below are fields of its published record, as the record writes them. The record itself is the file linked at the end of this page.</p>
      </div>
    </section>
    <section class="company-section company-width record-body" aria-labelledby="record-fields-title">
      <h2 id="record-fields-title">The record</h2>
      <dl class="record-fields">${list}</dl>${amendmentSection}
      <h2 id="record-file-title">The file</h2>
      <ul class="record-links">${fileLinks}</ul>
      <p class="record-sha">sha256 of the file: <code>${sha}</code></p>
    </section>
  </main>
  ${footer(up)}
</body>
</html>
`;
}

/**
 * The built field notes whose article-meta line names `id` ("EXP 015") as a whole token: [{ href, title }], href
 * relative to the site root. The record page says "no field note yet" only when this is empty.
 */
export function notesNaming(id, distDir = 'dist') {
  const dir = join(distDir, 'journal');
  if (!existsSync(dir)) return [];
  const token = new RegExp(`(^|[^0-9A-Za-z])${id.replace(/[^0-9A-Za-z ]/g, '')}(?![0-9])`);
  return readdirSync(dir).filter(name => name.endsWith('.html') && name !== 'index.html').sort().flatMap(name => {
    const html = readFileSync(join(dir, name), 'utf8');
    const meta = /class="article-meta">([^<]*)</.exec(html)?.[1] ?? '';
    if (!token.test(meta)) return [];
    const title = fragmentText(/<h1\b[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? name);
    return [{ href: `journal/${name}`, title }];
  });
}

/**
 * The amendments published beside a site record (data/<slug>/amendment-NN.json in the built site), in number order:
 * [{ href, label, date, title }], each title and date read from the amendment as written (EXP 012's first amendment has
 * no title, so none is shown for it). A file that is not valid JSON stops the build.
 */
export function amendmentsBeside(sitePath, distDir = 'dist') {
  const dir = sitePath.split('/').slice(0, -1).join('/');
  if (!existsSync(join(distDir, dir))) return [];
  return readdirSync(join(distDir, dir)).filter(name => /^amendment-\d{2}\.json$/.test(name)).sort().map(name => {
    const a = JSON.parse(readFileSync(join(distDir, dir, name), 'utf8'));
    const date = [a.date, a.authoredOn].find(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d) ?? null;
    return { href: `${dir}/${name}`, label: `Amendment ${name.slice('amendment-'.length, -'.json'.length)}`, date, title: typeof a.title === 'string' ? a.title : null };
  });
}

/**
 * Writes a record page for every ledger entry of the built home whose link is a JSON record and returns the map
 * { ledger href → 'records/<slug>/' } that scripts/site-index.mjs applies to experiment and update items. `root` holds
 * the repository (experiments/), `distDir` the built site.
 */
export function renderRecordPages({ root = '.', distDir = 'dist' } = {}) {
  const ledger = ledgerEntries(readFileSync(join(distDir, 'index.html'), 'utf8'), JSON.parse(readFileSync(join(distDir, 'data/experiments.json'), 'utf8')), distDir);
  const map = new Map();
  const slugs = new Set();
  for (const entry of ledger.filter(e => isRecordHref(e.href))) {
    const { repoPath, sitePath } = recordLocation(entry.href);
    const sourceFile = sitePath ? join(distDir, sitePath) : join(root, repoPath);
    if (!existsSync(sourceFile)) throw new Error(`Record pages: ${entry.id}'s record ${sitePath ?? repoPath} is not there`);
    const bytes = readFileSync(sourceFile);
    const record = JSON.parse(bytes.toString('utf8'));
    // The site's copy is linked on GitHub too only where the repository's file at the experiment's path is the same bytes.
    const slug = recordPageHref(entry.href).split('/')[1];
    if (record.experiment?.slug !== undefined && record.experiment.slug !== slug) throw new Error(`Record pages: ${entry.id}'s record calls itself "${record.experiment.slug}", its link "${slug}"`);
    const twin = sitePath ? `experiments/${slug}/${sitePath.split('/').at(-1)}` : null;
    const github = repoPath ? `${REPO_BLOB}${repoPath}` : twin && existsSync(join(root, twin)) && readFileSync(join(root, twin)).equals(bytes) ? `${REPO_BLOB}${twin}` : null;
    if (slugs.has(slug)) throw new Error(`Record pages: two records have the slug "${slug}"`);
    slugs.add(slug);
    const page = join(distDir, RECORDS_DIR, slug, 'index.html');
    if (existsSync(page)) throw new Error(`Record pages: ${RECORDS_DIR}/${slug}/index.html already exists in ${distDir}; it is rendered here, not committed`);
    const html = renderRecordPage({ entry, slug, record, bytes, links: { github, site: sitePath ?? null }, notes: notesNaming(entry.id, distDir), amendments: sitePath ? amendmentsBeside(sitePath, distDir) : [] });
    mkdirSync(join(distDir, RECORDS_DIR, slug), { recursive: true });
    writeFileSync(page, html);
    map.set(entry.href, recordPageHref(entry.href));
  }
  return map;
}
