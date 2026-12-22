// Section index pages (scripts/site-sections.mjs, mission rnd-site-ux-nav-1101 wave 3): journal/ and projects/ rendered
// from the site index items, and the All experiments section on a copy of the real experiments page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { ALL_EXPERIMENTS_ID, EXPERIMENTS_PAGE, JOURNAL_PAGE, PROJECTS_PAGE, addAllExperiments, canonicalUrl, isSiteUrl, experimentKind, noteKind, renderJournalIndex, renderProjectsIndex, renderSectionPages } from './site-sections.mjs';
import { SITE_ORIGIN, navSpan, normaliseHeader } from './site-header.mjs';
import { addBreadcrumbs, addChromeStylesheet, addFindLink, addRelated, escapeHtml, pageClass, NUMBER_PROVENANCE_DIRS, SECTION_INDEX_PAGES } from './site-chrome.mjs';
import { PAGES } from './number-provenance.mjs';
import { toolGuide, toolHref } from './tool-guide.mjs';
import { presentTools, renderToolGuideBody } from './tool-directory.mjs';

// Items in the site index contract, one note per committed field note (site/journal/*.html), dated a day apart so the
// month grouping spans several months; experiments and tools as the index has them.
const NOTE_SLUGS = readdirSync('site/journal').filter(n => n.endsWith('.html')).map(n => n.replace(/\.html$/, '')).sort();
const dayOf = i => new Date(Date.UTC(2026, 8, 1) + i * 3 * 86400000).toISOString().slice(0, 10);
const notes = NOTE_SLUGS.map((slug, i) => ({ type: 'note', id: `note-${slug}`, title: `Note ${slug} & <co>`, date: dayOf(i), stage: 'note', topics: ['t'], summary: `About ${slug}.`, href: `journal/${slug}.html` }));
const experiments = [
  { type: 'experiment', id: 'exp-005', title: 'Jev as a fast gate', date: '2026-09-29', stage: 'results', outcome: 'refuted', topics: ['t'], summary: 'Measured.', href: `journal/${NOTE_SLUGS[0]}.html` },
  { type: 'experiment', id: 'exp-006', title: 'Second', date: '2026-10-01', stage: 'pre-registered', topics: ['t'], summary: 'Planned.', href: `journal/${NOTE_SLUGS[0]}.html#plan` },
  { type: 'experiment', id: 'exp-010', title: 'From the repository', date: '2026-10-05', stage: 'recorded', topics: ['t'], summary: 'Recorded.', href: 'index.html#all-experiments' },
  { type: 'experiment', id: 'exp-001', title: 'Bench one', date: '2026-09-07', stage: 'recorded', topics: ['t'], summary: 'Recorded.', href: 'experiments/' },
];
const tools = readdirSync('site/projects', { withFileTypes: true }).filter(e => e.isDirectory()).map((e, i) => ({ type: 'tool', id: `tool-${e.name}`, title: `Tool ${e.name}`, date: dayOf(i), stage: 'tool', topics: ['t'], summary: 'A tool.', href: `projects/${e.name}/` }));
const ITEMS = [...notes, ...experiments, ...tools, { type: 'update', id: 'update-x', title: 'U', date: '2026-10-02', stage: 'note', topics: ['t'], summary: 'U.', href: `journal/${NOTE_SLUGS[1]}.html` }];

const publishedNina = '<article id="project-nina"></article>';
const cardsIn = html => [...html.matchAll(/<article class="tool-guide-card">([\s\S]*?)<\/article>/g)].map(m => m[1]);
const demoHrefs = html => cardsIn(html).flatMap(card =>
  [...card.matchAll(/href="\.\.\/(projects\/[^"#]+)(?:#[^"]+)?"/g)].map(m => m[1]));
const ids = html => [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
const rowHrefs = html => [...html.matchAll(/<li class="update-item" data-reveal><a href="([^"]+)">/g)].map(m => m[1]);
// A built page's local links resolve against the committed site (the section pages themselves are rendered here).
const resolves = (page, href) => {
  const path = href.split('#')[0];
  if (!path || /^https?:/.test(path)) return true;
  let target = posix.normalize(posix.join(posix.dirname(page), path));
  if (path.endsWith('/') || target === '.') target = posix.join(target, 'index.html');
  return [JOURNAL_PAGE, PROJECTS_PAGE].includes(target) || existsSync(join('site', target));
};

test('a URL is on the site only if it starts with the literal site origin: lookalike hosts are not', () => {
  assert.equal(canonicalUrl(JOURNAL_PAGE), 'https://odin-labs-ai.github.io/odin-rnd/journal/');
  assert.equal(canonicalUrl(PROJECTS_PAGE), 'https://odin-labs-ai.github.io/odin-rnd/projects/');
  for (const lookalike of [
    'https://odin-labs-aiXgithub.io/odin-rnd/journal/',
    'https://odin-labs-ai.githubXio/odin-rnd/journal/',
    'https://odin-labs-ai.github.io.example.com/odin-rnd/journal/',
    'https://example.com/https://odin-labs-ai.github.io/odin-rnd/',
    'http://odin-labs-ai.github.io/odin-rnd/journal/',
    'https://odin-labs-ai.github.io/odin-rndx/journal/',
  ]) assert.equal(isSiteUrl(lookalike), false, lookalike);
  assert.throws(() => canonicalUrl('../journal/index.html'), /not a section index page/);
  assert.throws(() => canonicalUrl('journal/x.html'), /not a section index page/);
});

test('the journal index lists every field note exactly once, newest first, grouped by month', () => {
  const html = renderJournalIndex(ITEMS);
  const hrefs = rowHrefs(html);
  assert.deepEqual([...hrefs].sort(), NOTE_SLUGS.map(s => `../journal/${s}.html`).sort(), 'every note, nothing else');
  assert.equal(new Set(hrefs).size, hrefs.length, 'no note twice');
  const dates = [...html.matchAll(/<time datetime="([^"]+)">/g)].map(m => m[1]);
  assert.deepEqual(dates, [...dates].sort().reverse(), 'newest first');
  const months = [...html.matchAll(/<section class="update-month" aria-label="([^"]+)">/g)].map(m => m[1]);
  assert.ok(months.length >= 3, 'several months');
  assert.equal(new Set(months).size, months.length, 'one heading per month');
  for (const m of html.matchAll(/<section class="update-month" aria-label="(\w+) (\d{4})">([\s\S]*?)<\/section>/g)) {
    const month = String(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'].indexOf(m[1]) + 1).padStart(2, '0');
    for (const [, d] of m[3].matchAll(/datetime="([^"]+)"/g)) assert.ok(d.startsWith(`${m[2]}-${month}-`), `${d} under ${m[1]} ${m[2]}`);
  }
});

test('a note\'s kind names the experiments whose ledger entry links it, from the items only', () => {
  assert.equal(noteKind(notes[0], ITEMS), 'Field note · EXP 005, EXP 006');
  assert.equal(noteKind(notes[2], ITEMS), 'Field note');
  assert.match(renderJournalIndex(ITEMS), /<span class="update-kind technical">FIELD NOTE · EXP 005, EXP 006<\/span>/);
  assert.equal(experimentKind(experiments[0]), 'EXP 005 · Results · Refuted');
  assert.equal(experimentKind(experiments[1]), 'EXP 006 · Pre-registered');
  assert.equal(experimentKind({ ...experiments[0], preregistered: false }), 'EXP 005 · Results · Not pre-registered · Refuted');
  assert.equal(experimentKind({ ...experiments[0], registeredPrivately: true }), 'EXP 005 · Results · Registered privately · Refuted');
  assert.throws(() => experimentKind({ ...experiments[0], stage: 'guessed' }), /no label/);
});

test('the section pages are well formed: one header and nav, the right section current, unique ids, links that resolve', () => {
  for (const [page, html, current] of [[JOURNAL_PAGE, renderJournalIndex(ITEMS), 'Notes &amp; updates'], [PROJECTS_PAGE, renderProjectsIndex(ITEMS), null]]) {
    assert.equal((html.match(/<header class="site-header[ "]/g) || []).length, 1, page);
    const { start, end } = navSpan(html, page);
    const nav = html.slice(start, end);
    assert.deepEqual([...nav.matchAll(/aria-current="page">([^<]*)</g)].map(m => m[1]), current ? [current] : [], page);
    assert.equal(normaliseHeader(html, { relPrefix: '../', current: current ? 'notes' : null }), html, `${page}: already canonical`);
    const all = ids(html);
    assert.equal(all.length, new Set(all).size, `${page}: unique ids`);
    for (const [, href] of html.matchAll(/(?:href|src)="([^"]+)"/g)) assert.ok(resolves(page, href), `${page}: ${href} resolves`);
    const canonical = html.match(/<link rel="canonical" href="([^"]+)">/)[1];
    assert.equal(canonical, `${SITE_ORIGIN}${page.slice(0, -'index.html'.length)}`, `${page}: canonical URL`);
    assert.ok(isSiteUrl(canonical), `${page}: canonical URL on the site`);
    assert.equal(html.match(/<meta property="og:url" content="([^"]+)">/)[1], canonical, `${page}: og:url`);
    assert.match(html, /<title>[^<]+ — Odin R&amp;D<\/title>/);
    if (page === JOURNAL_PAGE) assert.match(html, /&amp; &lt;co&gt;/, 'note text escaped');
    assert.doesNotMatch(html, /<co>/, `${page}: no raw markup from an item`);
  }
  assert.deepEqual(demoHrefs(renderProjectsIndex(ITEMS)).sort(), tools.map(t => t.href).sort(), 'every local demo has one direct action');
});

test('the site chrome leaves the section pages\' own trail alone and adds its Find link once, last', () => {
  for (const [page, html] of [[JOURNAL_PAGE, renderJournalIndex(ITEMS)], [PROJECTS_PAGE, renderProjectsIndex(ITEMS)]]) {
    const chromed = addRelated(addBreadcrumbs(addFindLink(addChromeStylesheet(html, '../', page), '../', page), [{ label: 'Home', href: '../' }, { label: 'X' }], page), [], page);
    assert.equal((chromed.match(/<nav class="crumbs"/g) || []).length, 1, `${page}: one trail`);
    const { start, end } = navSpan(chromed, page);
    const labels = [...chromed.slice(start, end).matchAll(/>([^<]+)<\/a>/g)].map(m => m[1]);
    assert.equal(labels.filter(l => l === 'Find').length, 1);
    assert.equal(labels.at(-1), 'Find');
  }
  // site-chrome exempts both by name (SECTION_INDEX_PAGES): a list of notes or tools is not a note or a tool, so it gets
  // no trail from the chrome (its own is the one), no related aside, and needs no index item of its own.
  assert.ok(SECTION_INDEX_PAGES.has(JOURNAL_PAGE) && SECTION_INDEX_PAGES.has(PROJECTS_PAGE));
  assert.equal(pageClass(JOURNAL_PAGE), 'note', 'by its path; the exemption is what passes it over');
  assert.equal(pageClass(PROJECTS_PAGE), null);
});

test('neither section page is under number provenance; their chrome carries no digit outside a <time>', () => {
  for (const page of [JOURNAL_PAGE, PROJECTS_PAGE]) {
    assert.ok(!PAGES.includes(page), `${page} is not a number-provenance page`);
    assert.ok(!NUMBER_PROVENANCE_DIRS.some(dir => page.startsWith(dir)), `${page} is not under a provenance dir`);
  }
  for (const html of [renderJournalIndex(ITEMS), renderProjectsIndex(ITEMS)]) {
    // Everything but the item rows and the month headings: head, header, trail, hero, footer.
    const chrome = html.replace(/<head>[\s\S]*<\/head>/, '').replace(/<section class="company-section[\s\S]*?<\/section>\s*<\/main>/, '</main>').replace(/<[^>]+>/g, ' ');
    assert.doesNotMatch(chrome, /\d/);
  }
  // Dates read as on the updates page ("6 Nov 2026"), each in a <time> with its ISO day.
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  for (const [, datetime, text] of renderJournalIndex(ITEMS).matchAll(/<time datetime="([^"]+)">([^<]*)<\/time>/g)) {
    const [y, m, d] = datetime.split('-');
    assert.equal(text, `${Number(d)} ${MON[Number(m) - 1]} ${y}`);
  }
});

test('the real experiments page gains one All experiments section, last in <main>, the rest byte for byte', () => {
  const page = readFileSync(join('site', EXPERIMENTS_PAGE), 'utf8');
  assert.ok(!page.includes(`id="${ALL_EXPERIMENTS_ID}`), 'the id is free on the page');
  const out = addAllExperiments(page, ITEMS, '../');
  assert.equal(addAllExperiments(out, ITEMS, '../'), out, 'idempotent');
  const at = out.indexOf(`<section class="company-section company-width updates-all" id="${ALL_EXPERIMENTS_ID}"`);
  const section = out.slice(at, out.indexOf('</main>'));
  assert.equal(out.slice(0, at), page.slice(0, page.indexOf('</main>')), 'before: unchanged');
  assert.equal(out.slice(out.indexOf('</main>')), page.slice(page.indexOf('</main>')), 'after: unchanged');
  assert.ok(out.indexOf('</main>') < out.indexOf('<footer class="site-footer'), 'before the footer');
  const hrefs = rowHrefs(section);
  assert.deepEqual(hrefs, ['../index.html#all-experiments', `../journal/${NOTE_SLUGS[0]}.html#plan`, `../journal/${NOTE_SLUGS[0]}.html`, '../experiments/'], 'every experiment once, newest number first');
  const kinds = [...section.matchAll(/update-kind technical">([^<]+)</g)].map(m => m[1]);
  assert.deepEqual(kinds, ['EXP 010 · RECORDED', 'EXP 006 · PRE-REGISTERED', 'EXP 005 · RESULTS · REFUTED', 'EXP 001 · RECORDED']);
  const all = ids(out);
  assert.equal(all.length, new Set(all).size, 'unique ids');
  for (const href of hrefs) assert.ok(resolves(EXPERIMENTS_PAGE, href), href);
  assert.throws(() => addAllExperiments('<main></main><main></main>', ITEMS, '../'), /exactly one <\/main>/);
  assert.throws(() => addAllExperiments(page, ITEMS, './'), /prefix/);
  assert.throws(() => addAllExperiments(page, notes, '../'), /no experiments/);
});

test('renderSectionPages writes both pages and the section into a built copy, and refuses to overwrite a page', () => {
  const dir = mkdtempSync(join(tmpdir(), 'site-sections-'));
  try {
    writeFileSync(join(dir, 'index.html'), publishedNina);
    mkdirSync(join(dir, 'experiments'), { recursive: true });
    cpSync(join('site', EXPERIMENTS_PAGE), join(dir, EXPERIMENTS_PAGE));
    assert.deepEqual(renderSectionPages({ distDir: dir, items: ITEMS }), [JOURNAL_PAGE, PROJECTS_PAGE, EXPERIMENTS_PAGE]);
    assert.equal(readFileSync(join(dir, JOURNAL_PAGE), 'utf8'), renderJournalIndex(ITEMS));
    assert.equal(readFileSync(join(dir, PROJECTS_PAGE), 'utf8'), renderProjectsIndex(ITEMS, publishedNina));
    assert.equal((readFileSync(join(dir, EXPERIMENTS_PAGE), 'utf8').match(new RegExp(`id="${ALL_EXPERIMENTS_ID}"`, 'g')) || []).length, 1);
    assert.throws(() => renderSectionPages({ distDir: dir, items: ITEMS }), /already exists/);
    assert.ok(!existsSync(join('site', JOURNAL_PAGE)) && !existsSync(join('site', PROJECTS_PAGE)), 'nothing committed under those paths');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an item without a date, or no items of a kind, stops the render', () => {
  assert.throws(() => renderJournalIndex([{ ...notes[0], date: 'soon' }]), /no date/);
  assert.throws(() => renderJournalIndex(tools), /no field notes/);
  assert.throws(() => renderProjectsIndex(undefined), /items/);
  assert.throws(() => renderJournalIndex(undefined), /items/);
});

// Wave 6 (lane D): each index page's opening actions lead somewhere a visitor can use from there.
test('the experiments page opens with All experiments, which the build adds on the same page, and no way back', () => {
  const page = readFileSync(join('site', EXPERIMENTS_PAGE), 'utf8');
  const actions = page.slice(page.indexOf('<div class="company-actions">'), page.indexOf('</div>', page.indexOf('<div class="company-actions">')));
  const links = [...actions.matchAll(/<a( class="button button-primary")? href="([^"]+)">([^<]+)<\/a>/g)].map(m => ({ primary: Boolean(m[1]), href: m[2], text: m[3] }));
  assert.deepEqual(links[0], { primary: true, href: `#${ALL_EXPERIMENTS_ID}`, text: 'All experiments' });
  assert.equal(links.filter(l => l.primary).length, 1);
  assert.doesNotMatch(page, /Back to the experiments/);
  assert.match(page.slice(page.indexOf('<p class="company-lead">'), page.indexOf('</p>', page.indexOf('<p class="company-lead">'))), /list of all our experiments/, 'the lead says the page holds the full list');
  // The primary target exists only once the build has added the section: on the built page, exactly once.
  assert.ok(!page.includes(`id="${ALL_EXPERIMENTS_ID}"`));
  assert.equal((addAllExperiments(page, ITEMS, '../').match(new RegExp(`id="${ALL_EXPERIMENTS_ID}"`, 'g')) || []).length, 1);
});

test('the tool guide groups the published entries and gives each a first step and a source', () => {
  const html = renderProjectsIndex(ITEMS, publishedNina);
  const sections = [...html.matchAll(/<section class="tool-guide-group" id="([^"]+)"[^>]*><h2[^>]*>([^<]+)<\/h2>/g)];
  assert.deepEqual(sections.map(m => m[2]), ['Odin tools', 'Tools we tested', 'Research materials']);
  for (const [, id, title] of sections) assert.ok(html.includes(`href="#${id}">${title}</a>`), title);
  const cards = cardsIn(html);
  assert.equal(cards.length, Object.keys(toolGuide).length);
  for (const entry of Object.values(toolGuide)) {
    const card = cards.find(c => c.includes(`<h3>${escapeHtml(entry.title)}</h3>`));
    assert.ok(card?.includes(escapeHtml(entry.what)), entry.title);
    assert.ok(card.includes(escapeHtml(entry.use)), entry.title);
    for (const href of [entry.startHref, entry.sourceHref]) assert.ok(card.includes(`href="${toolHref(href, '../')}"`), href);
  }
  assert.match(html, /href="\.\.\/#projects"/, 'homepage tools accessible through navigation');
});

test('the guide lists only published demos and keeps nina out when its homepage gate is closed', () => {
  const oneDemo = tools.find(item => item.id === 'tool-ci-witness');
  const html = renderProjectsIndex([oneDemo], '<main></main>');
  assert.deepEqual(demoHrefs(html), [oneDemo.href]);
  assert.doesNotMatch(html, /<h3>nina<\/h3>|<h2[^>]*>Tools we tested<\/h2>/);
  assert.match(html, /<h3>Blueprint Conformance Engine<\/h3>/);
  assert.deepEqual(demoHrefs(renderProjectsIndex(notes)), []);
  assert.throws(() => renderProjectsIndex([{ ...oneDemo, href: 'projects/new-demo/' }]), /missing tool guide for projects\/new-demo/);
});

test('tool entries whose first step is off-site (001, 003) render on the projects index with no published page behind them', () => {
  for (const key of ['001', '003']) assert.match(toolGuide[key].startHref, /^https:\/\//, `${key} starts off-site`);
  // No tool page is published at all: the off-site entries skip the published-page check and still render.
  for (const html of [renderProjectsIndex([], '<main></main>'), renderProjectsIndex(ITEMS, publishedNina)]) {
    for (const key of ['001', '003']) {
      const card = cardsIn(html).find(c => c.includes(`<h3>${escapeHtml(toolGuide[key].title)}</h3>`));
      assert.ok(card, `${key}: its card is on the projects index`);
      assert.ok(card.includes(`<a class="tool-start" href="${escapeHtml(toolGuide[key].startHref)}">`), `${key}: its off-site first step, unprefixed`);
    }
  }
});

test('a published tool page matches its guide entry whatever the form of its address: fragment, index.html, trailing slash', () => {
  const ci = tools.find(item => item.id === 'tool-ci-witness');
  assert.equal(toolGuide['ci-witness'].startHref, 'projects/ci-witness/#recording', 'the guide entry carries a fragment');
  for (const href of ['projects/ci-witness/', 'projects/ci-witness', 'projects/ci-witness/index.html', 'projects/ci-witness/#recording', 'projects/ci-witness/index.html#top']) {
    const html = renderProjectsIndex([{ ...ci, href }], '<main></main>');
    assert.ok(cardsIn(html).some(c => c.includes(`<h3>${escapeHtml(toolGuide['ci-witness'].title)}</h3>`)), `${href}: the CI Witness card renders`);
  }
  // A different page (not the same address in another form) is still refused, never matched loosely.
  for (const href of ['projects/ci-witness/extra/', 'projects/ci-witness.html', 'projects/ci-witnesses/']) {
    assert.throws(() => renderProjectsIndex([{ ...ci, href }], '<main></main>'), /missing tool guide/, href);
  }
});

test('a tool link with a query string is written HTML-escaped in its href, which a browser decodes back to the URL', () => {
  toolGuide['zz-query'] = { ...toolGuide['001'], startHref: 'https://example.invalid/start?a=1&b=2', sourceHref: 'https://example.invalid/src?x=1&y=2' };
  try {
    const body = renderToolGuideBody('zz-query');
    assert.ok(body.includes('href="https://example.invalid/start?a=1&amp;b=2"'), 'start link');
    assert.ok(body.includes('href="https://example.invalid/src?x=1&amp;y=2"'), 'source link');
    assert.doesNotMatch(body, /href="[^"]*&(?!amp;)/, 'no bare & inside an href');
  } finally { delete toolGuide['zz-query']; }
});

test('a home tool row with a second project-links block keeps that block\'s links in the tool notes', () => {
  const home = readFileSync('site/index.html', 'utf8');
  const section = /<section class="projects content-section"[\s\S]*?<\/section>/.exec(home)[0];
  const row003 = /<article class="project-row"><div class="project-number">003<[\s\S]*?<\/article>/.exec(section)[0];
  const second = '<div class="project-links"><a href="https://example.invalid/second-block">Second block link</a></div>';
  const withSecond = row003.replace(/(<div class="project-links">[\s\S]*?<\/div>)/, `$1${second}`);
  assert.notEqual(withSecond, row003);
  const out = presentTools(section.replace(row003, withSecond));
  const card = /<article\b[^>]* data-tool="003">[\s\S]*?<\/article>/.exec(out)[0];
  const notes = /<details class="tool-notes">[\s\S]*<\/details>/.exec(card)[0];
  assert.ok(notes.includes(second), 'the second block is kept, whole, in the notes');
  assert.ok(card.includes(`href="${toolGuide['003'].startHref}"`), 'the first step still leads where the guide says');
  // A row with no project-links at all is refused, never rendered without its actions.
  assert.throws(() => presentTools(section.replace(row003, row003.replace(/<div class="project-links">[\s\S]*?<\/div>/, ''))), /Missing title or actions in tool 003/);
});
