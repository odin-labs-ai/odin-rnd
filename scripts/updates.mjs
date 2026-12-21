// The updates feed: one dated line for every record this site publishes, newest first. Nothing here is written per
// experiment. Entries come from the built site (pnpm build --refresh-updates): every pre-registration, amendment, erratum and results
// record under dist/data/<slug>/, the recorded BCE recipes, the measured Laya comparison, the tools under projects/ and
// the field notes that belong to no experiment. Each entry's text is the record's own words: an amendment's or
// erratum's title (or ERRATUM_TEXT's line, where a frozen title overstates its record), a result's full status as
// the home page's experiment ledger states it.
//
// A date, once written to site/data/updates.json, is frozen: regenerating keeps it. A new entry takes the record's own
// `date` when it has one, otherwise the day the file was first committed to this repository; with neither, --write
// refuses (never the wall clock). So the same tree always renders the same feed, and dates never move when CI
// re-records an experiment.
//
//   pnpm build --refresh-updates                 regenerate source and built updates before all final gates
//   node scripts/updates.mjs --check                 exit 1 when the committed feed or blocks differ from a fresh render
//
// The rendered blocks are committed HTML (site/index.html between the updates markers, and site/updates/index.html),
// like the Laya bench: scripts/updates.test.mjs fails when they are stale.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { journalRows, ledgerEntries, textOf } from './experiment-ledger.mjs';
import { TITLES_PATH } from './site-index.mjs';

export const FEED_PATH = 'site/data/updates.json';
export const HOME_PATH = 'site/index.html';
export const PAGE_PATH = 'site/updates/index.html';
export const HOME_LATEST = 4;
const HOME_START = '<!-- updates: rendered by scripts/updates.mjs --write from site/data/updates.json; do not edit by hand -->';
const HOME_END = '<!-- /updates -->';
const PAGE_START = '<!-- updates-list: rendered by scripts/updates.mjs --write from site/data/updates.json; do not edit by hand -->';
const PAGE_END = '<!-- /updates-list -->';
export const KIND_ORDER = ['Results', 'Erratum', 'Amendment', 'Pre-registered', 'Measured', 'Recorded', 'Tool', 'Field note'];

const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const dayOf = stamp => (/^\d{4}-\d{2}-\d{2}/.exec(String(stamp ?? ''))?.[0]);
const expNumber = id => Number(/^EXP (\d{3})/.exec(id ?? '')?.[1] ?? -1);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const humanDay = day => { const [y, m, d] = day.split('-').map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; };
const monthOf = day => { const [y, m] = day.split('-').map(Number); return `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][m - 1]} ${y}`; };

/** The first sentence of a status: up to the first full stop that ends a sentence. */
export function firstSentence(text) {
  const match = /^.*?[.!?](?=\s+[A-Z(]|$)/s.exec(String(text).trim());
  return (match ? match[0] : String(text).trim()).replace(/\s+/g, ' ');
}

/** An amendment's or erratum's own title as a sentence, unedited apart from the closing full stop. */
export function titleSentence(title) {
  const sentence = String(title).trim();
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** The day `file` was first committed, or null when git has no record of it. */
export function firstCommitDay(file, cwd = process.cwd()) {
  try {
    const days = execFileSync('git', ['log', '--diff-filter=A', '--format=%cs', '--follow', '--', file], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').filter(Boolean);
    return days.length ? days[days.length - 1] : null;
  } catch { return null; }
}

// The Pre-registered line says the plan was published before any counted run. That is not true of every record:
// EXP 023's plan was committed before its capture was fetched but published, in a pull request, only after it, and the
// capture reads pull requests that already existed. Such a record gets its own line here; the frozen record itself is not edited.
// Only an entry's date is frozen (buildFeed), so this text can be corrected without moving any published date.
export const PREREG_TEXT = new Map([
  ['EXP 023', 'The question and how it will be scored were committed before the counted capture was fetched, and published in a pull request opened about eleven minutes after it; the capture is a retrospective read of pull requests that already existed.'],
]);

// An amendment's or erratum's line is its own title, except where a frozen title overstates what the record says.
// EXP 023's erratum 02 title says its code fixes left results.json unchanged, but its own parent record says the
// preregistrationSha256 field in results.json did change. The frozen record is not edited; the feed states it plainly.
export const ERRATUM_TEXT = new Map([
  ['EXP 023/erratum-02.json', 'Erratum 02: ten defects from a second independent review -- three real code fixes (each verified to leave every counted number in results.json unchanged; only its preregistrationSha256 field changed), one metric\'s text corrected to match the frozen script it was always inconsistent with, and six disclosures.'],
]);

/**
 * Every entry the built site supports, without dates: { key, experiment, title, kind, text, href, source, ownDate, file }.
 * `root` is the checkout (site/ and dist/ beneath it).
 */
export function candidates(root = '.') {
  const dist = join(root, 'dist');
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const report = JSON.parse(readFileSync(join(dist, 'data/experiments.json'), 'utf8'));
  const ledger = ledgerEntries(html, report, dist);
  const byId = new Map(ledger.map(entry => [entry.id, entry]));
  const out = [];
  const add = entry => out.push(entry);
  // An experiment whose frozen title is longer than a Find title may be has a short title in site/data/find-titles.json,
  // and its updates carry that title, so Find can show each update's own title in full. scripts/site-index.mjs checks
  // every short title against the ledger and the index's limit; the ledger and the record page keep the frozen title.
  const titlesFile = join(root, TITLES_PATH);
  const shortTitles = existsSync(titlesFile) ? JSON.parse(readFileSync(titlesFile, 'utf8')).experiments ?? {} : {};

  // The three recorded BCE recipes, as one entry. CI re-records the report on every publish, so its run date is used only
  // when the entry is first written; the text names no date or score that a re-recording could change.
  add({ key: 'exp-001-003-recorded', experiment: 'EXP 001–003', title: 'Three blueprint recipes', kind: 'Recorded', text: 'Each recipe applies one unchanged architectural rule to a conforming tree and to a deliberately drifted tree; the engine scored every conforming tree GREEN and every drifted tree RED.', href: 'experiments/#bench', source: 'data/experiments.json', file: 'site/data/experiments.json', ownDate: dayOf(report.completedAt) });

  const laya = byId.get('EXP 004');
  if (laya) add({ key: 'exp-004-measured', experiment: 'EXP 004', title: laya.title, kind: 'Measured', text: laya.status, href: laya.href, source: 'data/laya-vs-jev/manifest.json', file: 'site/data/laya-vs-jev/manifest.json', ownDate: dayOf(JSON.parse(readFileSync(join(dist, 'data/laya-vs-jev/manifest.json'), 'utf8')).copiedAt) });

  for (const slug of readdirSync(join(dist, 'data'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()) {
    const dir = join(dist, 'data', slug);
    const preregFile = join(dir, 'preregistration.json');
    if (!existsSync(preregFile)) continue;
    const { id, title: frozenTitle, authoredOn } = JSON.parse(readFileSync(preregFile, 'utf8')).experiment;
    const title = shortTitles[id] ?? frozenTitle;
    const listed = byId.get(id);
    const href = listed && !listed.href.startsWith('data/') ? listed.href : `data/${slug}/preregistration.json`;
    const n = String(expNumber(id)).padStart(3, '0');
    const later = readdirSync(dir).filter(name => /^(amendment|erratum)-\d{2}\.json$/.test(name)).sort().map(file => ({ file, record: JSON.parse(readFileSync(join(dir, file), 'utf8')) }));
    // The plan's entry says it was published before any counted run. Where that overstates it, either a later dated
    // record of the experiment says how it was published instead, in its own words (preregistrationNotice; at most one
    // may), or PREREG_TEXT above does, for a record that carries no such notice. One experiment may not have both.
    // A notice that is present must be a non-empty string: a malformed or blank one is refused, never read as absent
    // (that would silently restore the default line, or hide a clash with PREREG_TEXT below).
    for (const { file, record } of later) {
      if ('preregistrationNotice' in record && !(typeof record.preregistrationNotice === 'string' && record.preregistrationNotice.trim())) throw new Error(`Updates: ${id}'s ${file} has a preregistrationNotice that is not a non-empty string`);
    }
    const notices = later.filter(({ record }) => 'preregistrationNotice' in record);
    if (notices.length > 1) throw new Error(`Updates: ${id} has more than one record with a preregistrationNotice (${notices.map(({ file }) => file).join(', ')})`);
    if (notices.length && PREREG_TEXT.has(id)) throw new Error(`Updates: ${id} has both a preregistrationNotice (${notices[0].file}) and a PREREG_TEXT line; keep one`);
    const planText = notices.length ? notices[0].record.preregistrationNotice.trim() : PREREG_TEXT.get(id) ?? 'The question and how it will be scored were published before any counted run.';
    // A frozen entry's date never moves (buildFeed's own `frozen` lookup), so this only ever dates a new entry: the
    // record's own authoredOn when it has one, never the day this particular copy landed in site/data/ (which can
    // be well after authoredOn and even after the record's own later amendments and errata, misordering the feed).
    add({ key: `exp-${n}-preregistration`, experiment: id, title, kind: 'Pre-registered', text: planText, href, source: `data/${slug}/preregistration.json`, file: `site/data/${slug}/preregistration.json`, ownDate: dayOf(authoredOn) });
    for (const { file, record } of later) {
      const kind = file.startsWith('amendment') ? 'Amendment' : 'Erratum';
      // EXP 012's amendment 01 (frozen 2026-10-21) has no title; its full `why` is retained so a later limitation cannot be dropped.
      const own = typeof record.title === 'string' && record.title ? titleSentence(record.title) : typeof record.why === 'string' && record.why ? record.why.trim() : '';
      if (!own) throw new Error(`Updates: data/${slug}/${file} has no title and no why to quote`);
      const date = [record.date, record.title ? undefined : record.authoredOn].find(d => /^\d{4}-\d{2}-\d{2}$/.test(d ?? ''));
      // An experiment with a page links it from every update; without one, an amendment or erratum links its own record,
      // never the frozen pre-registration, whose frozen words an amendment may override (EXP 015's amendment 01
      // withdraws its promise to publish the rows).
      const ownHref = href.startsWith('data/') ? `data/${slug}/${file}` : href;
      add({ key: `exp-${n}-${file.replace(/\.json$/, '')}`, experiment: id, title, kind, text: ERRATUM_TEXT.get(`${id}/${file}`) ?? own, href: ownHref, source: `data/${slug}/${file}`, file: `site/data/${slug}/${file}`, ownDate: date });
    }
    if (existsSync(join(dir, 'results.json'))) {
      if (!listed) throw new Error(`Updates: ${id} publishes results but is not in the experiment ledger`);
      add({ key: `exp-${n}-results`, experiment: id, title, kind: 'Results', text: listed.status, href, source: `data/${slug}/results.json`, file: `site/data/${slug}/results.json` });
    }
  }

  for (const project of readdirSync(join(root, 'site/projects'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()) {
    const page = readFileSync(join(root, 'site/projects', project, 'index.html'), 'utf8');
    const name = textOf(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(page)?.[1] ?? '');
    const description = /<meta name="description" content="([^"]*)"/.exec(page)?.[1];
    if (!name || !description) throw new Error(`Updates: projects/${project}/index.html needs an h1 and a meta description`);
    add({ key: `tool-${project}`, experiment: null, title: name, kind: 'Tool', text: textOf(description), href: `projects/${project}/`, source: `projects/${project}/`, file: `site/projects/${project}/index.html` });
  }

  // Field notes that belong to no experiment: the build and research notes, dated by their own row.
  const source = readFileSync(join(root, HOME_PATH), 'utf8');
  for (const part of source.split('<a class="journal-row" href="').slice(1)) {
    const body = part.slice(0, part.indexOf('</a>'));
    const label = /<span class="technical">([^<]*)<\/span>/.exec(body)?.[1] ?? '';
    if (!/^(BUILD|RESEARCH) NOTE/.test(label)) continue;
    const href = part.slice(0, part.indexOf('"'));
    const row = journalRows(`<a class="journal-row" href="${part}`)[0];
    const datetime = /<time datetime="(\d{4}-\d{2}-\d{2})">/.exec(body)?.[1];
    add({ key: `note-${href.replace(/^journal\/|\.html$/g, '')}`, experiment: null, title: row.heading, kind: 'Field note', text: row.text, href, source: href, file: `site/${href}`, ownDate: datetime });
  }

  const keys = out.map(entry => entry.key);
  const repeated = keys.find((key, i) => keys.indexOf(key) !== i);
  if (repeated) throw new Error(`Updates: ${repeated} appears twice`);
  return out;
}

/** Newest first; on the same day results before errata, amendments and pre-registrations; then the higher number. */
export function sortUpdates(entries) {
  return [...entries].sort((a, b) => b.date.localeCompare(a.date)
    || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)
    || expNumber(b.experiment) - expNumber(a.experiment)
    || a.key.localeCompare(b.key));
}

/** The feed: frozen dates from `previous`, otherwise the record's own date or its first commit. Never the wall clock:
 *  an entry with none of those is refused, so the same tree always renders the same feed. */
export function buildFeed(list, previous = null, { root = '.', commitDay = firstCommitDay } = {}) {
  const frozen = new Map((previous?.updates ?? []).map(entry => [entry.key, entry.date]));
  const updates = list.map(({ ownDate, file, ...entry }) => {
    const date = frozen.get(entry.key) ?? ownDate ?? commitDay(file, root);
    if (!date) throw new Error(`Updates: ${file} has no date of its own and is not committed yet. Commit it (or give the record a "date"), then run --write again.`);
    return { ...entry, date };
  });
  return {
    schemaVersion: 1,
    site: 'https://odin-labs-ai.github.io/odin-rnd/',
    about: 'Every record this site publishes, newest first. A date is the record\'s own date, or the day it was first published in this repository.',
    updates: sortUpdates(updates),
  };
}

const link = (href, prefix) => (/^https?:/.test(href) ? href : `${prefix}${href}`);
const item = (entry, prefix) => `<li class="update-item" data-reveal><a href="${escape(link(entry.href, prefix))}"><time datetime="${entry.date}">${humanDay(entry.date)}</time><span class="update-kind technical">${escape(entry.kind.toUpperCase())}${entry.experiment ? ` · ${escape(entry.experiment)}` : ''}</span><span class="update-title">${escape(entry.title)}</span><span class="update-text">${escape(entry.text)}</span></a></li>`;

/** The home page block: the latest few entries and a way to all of them. */
export function renderHome(feed) {
  // './' keeps these links textually distinct from the field-note rows' hrefs, which other generators anchor on.
  const latest = feed.updates.slice(0, HOME_LATEST).map(entry => item(entry, './')).join('');
  return `${HOME_START}
    <section class="updates-feed content-section" id="updates" aria-labelledby="updates-title">
      <div class="section-heading"><h2 id="updates-title">Latest from <br>the floor.</h2><p>What we published most recently: plans written down before a run, results, corrections and new tools. <a href="updates/">See all updates</a></p></div>
      <ol class="update-list" aria-labelledby="updates-title">${latest}</ol>
    </section>
    ${HOME_END}`;
}

/** The updates page's list: every entry, grouped by month. */
export function renderPage(feed) {
  const groups = [];
  for (const entry of feed.updates) {
    const month = monthOf(entry.date);
    if (groups.at(-1)?.month !== month) groups.push({ month, entries: [] });
    groups.at(-1).entries.push(entry);
  }
  const body = groups.map(group => `<section class="update-month" aria-label="${escape(group.month)}"><h2 class="technical">${escape(group.month.toUpperCase())}</h2><ol class="update-list">${group.entries.map(entry => item(entry, '../')).join('')}</ol></section>`).join('');
  return `${PAGE_START}${body}${PAGE_END}`;
}

/** `text` with the block between `start` and `end` (markers included) replaced by `block`. */
export function replaceBlock(text, start, end, block) {
  const a = text.indexOf(start), b = text.indexOf(end);
  if (a < 0 || b < a) throw new Error(`Updates: markers ${start.slice(0, 30)}… not found in order`);
  return text.slice(0, a) + block + text.slice(b + end.length);
}

const feedText = feed => `${JSON.stringify(feed, null, 2)}\n`;

/** What --write would write, from the built site and the committed feed. */
export function render(root = '.', options = {}) {
  const previous = existsSync(join(root, FEED_PATH)) ? JSON.parse(readFileSync(join(root, FEED_PATH), 'utf8')) : null;
  const feed = buildFeed(candidates(root), previous, { root, ...options });
  const home = readFileSync(join(root, HOME_PATH), 'utf8');
  const page = readFileSync(join(root, PAGE_PATH), 'utf8');
  return {
    feed,
    files: {
      [FEED_PATH]: feedText(feed),
      [HOME_PATH]: replaceBlock(home, HOME_START, HOME_END, renderHome(feed)),
      [PAGE_PATH]: replaceBlock(page, PAGE_START, PAGE_END, renderPage(feed)),
    },
  };
}

/**
 * Explicit build authoring step, after the ledger/data render and before feeds consume updates.
 * Prepare every replacement before writing. Keep the generated home/updates content outside the
 * marked blocks; copying the source pages wholesale would discard already-rendered build output.
 */
export function refreshDuringBuild(root = '.', options = {}) {
  const { files, feed } = render(root, options);
  const builtHome = readFileSync(join(root, 'dist/index.html'), 'utf8');
  const builtPage = readFileSync(join(root, 'dist/updates/index.html'), 'utf8');
  const outputs = {
    ...files,
    'dist/data/updates.json': feedText(feed),
    'dist/index.html': replaceBlock(builtHome, HOME_START, HOME_END, renderHome(feed)),
    'dist/updates/index.html': replaceBlock(builtPage, PAGE_START, PAGE_END, renderPage(feed)),
  };
  for (const [path, text] of Object.entries(outputs)) writeFileSync(join(root, path), text);
  return feed;
}

/** The paths whose committed text differs from a fresh render. */
export function stale(root = '.', options = {}) {
  const { files } = render(root, options);
  return Object.entries(files).filter(([path, text]) => !existsSync(join(root, path)) || readFileSync(join(root, path), 'utf8') !== text).map(([path]) => path);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (!existsSync('dist/index.html')) { console.error('Updates: build and refresh the source feed with pnpm build --refresh-updates.'); process.exit(1); }
  if (mode === '--write') {
    const { files, feed } = render('.');
    for (const [path, text] of Object.entries(files)) writeFileSync(path, text);
    console.log(`Wrote ${feed.updates.length} updates to ${FEED_PATH}, ${HOME_PATH} and ${PAGE_PATH}.`);
  } else if (mode === '--check') {
    const paths = stale('.');
    if (paths.length) { console.error(`Updates are stale in ${paths.join(', ')}. Run: pnpm build --refresh-updates`); process.exit(1); }
    console.log('Updates feed and rendered blocks are current.');
  } else {
    console.error('Usage: node scripts/updates.mjs --write | --check');
    process.exit(2);
  }
}
