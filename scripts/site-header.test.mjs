// One header navigation (scripts/site-header.mjs, mission rnd-site-ux-nav-1101 wave 3): run on copies of the real
// committed pages (every site/**/*.html), never on the files themselves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { DESTINATIONS, FOOTER_LINKS, HEADER_LABELS, KNOWN_LABELS, RETIRED_LABELS, SITE_ORIGIN, addFooterLinks, canonicalHeader, canonicalNav, labelText, navSpan, normaliseHeader, normaliseHeaders, retiredTargets, sectionFor } from './site-header.mjs';
import { addFindLink, FIND_EXEMPT } from './site-chrome.mjs';
import { checkPage, NUMBER_WORDS, PAGES } from './number-provenance.mjs';

const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : []);
const PAGE_FILES = walk('site').map(f => relative('site', f).split(sep).join('/')).sort();
const read = rel => readFileSync(join('site', rel), 'utf8');
const prefixOf = rel => (rel === '404.html' ? SITE_ORIGIN : '../'.repeat(rel.split('/').length - 1));
const normalise = (html, rel) => normaliseHeader(html, { relPrefix: prefixOf(rel), current: sectionFor(rel), label: rel });
const navOf = html => { const { start, end } = navSpan(html); return html.slice(start, end); };
// The link texts as a reader sees them (& is written &amp;).
const labels = nav => [...nav.matchAll(/<a\b[^>]*>([^<]*)<\/a>/g)].map(m => m[1].replaceAll('&amp;', '&'));
const CANONICAL = DESTINATIONS.map(d => d.label);
const BACK = '<a class="parent-site-link" href="https://odin-labs.ai/"><span aria-hidden="true">←</span> Back to odin-labs.ai</a>';

test('the real pages cover the old and new header variants', () => {
  assert.ok(PAGE_FILES.length >= 50, `${PAGE_FILES.length} committed pages`);
  const navs = new Set(PAGE_FILES.map(rel => labels(navOf(read(rel))).join('|')));
  assert.ok(navs.size >= 5, 'several distinct variants before the pass');
  assert.ok([...navs].some(n => n.includes('The floor') && n.includes('Open source')), 'the first edition nav is among them');
});

test('every page gets one nav with the canonical destinations in order, the old labels retired', () => {
  for (const rel of PAGE_FILES) {
    const out = normalise(read(rel), rel);
    const header = out.match(/<header class="site-header[\s\S]*?<\/header>/g);
    assert.equal(header.length, 1, `${rel}: one header`);
    assert.equal((header[0].match(/<nav\b/g) || []).length, 1, `${rel}: one nav`);
    assert.ok(navOf(out).includes(`</details><a href="${prefixOf(rel)}#projects">Tools</a>`), `${rel}: Tools is reachable with Menu closed`);
    const got = labels(navOf(out));
    const want = rel === '404.html' ? [...CANONICAL, 'Find'] : CANONICAL;
    assert.deepEqual(got, want, `${rel}: canonical order`);
    assert.doesNotMatch(navOf(out), /The floor|Open source/, `${rel}: old labels retired in the nav`);
  }
});

test('only the nav changes: brand, View source and Back to odin-labs.ai stay byte for byte', () => {
  for (const rel of PAGE_FILES) {
    // As the build has it by then: the back link appended inside the header.
    const before = read(rel).replace(/(<header class="site-header[^"]*"[^>]*>[\s\S]*?)<\/header>/, `$1${BACK}</header>`);
    const after = normalise(before, rel);
    const a = navSpan(before), b = navSpan(after);
    assert.equal(after.slice(0, b.start), before.slice(0, a.start), `${rel}: everything before the nav`);
    assert.equal(after.slice(b.end), before.slice(a.end), `${rel}: everything after the nav`);
    const header = after.match(/<header class="site-header[\s\S]*?<\/header>/)[0];
    assert.match(header, /class="wordmark" aria-label="Odin Labs R&amp;D home"/, `${rel}: brand`);
    assert.match(header, /<a class="source-link" href="https:\/\/github\.com\/odin-labs-ai\/odin-rnd">View source/, `${rel}: source link`);
    assert.ok(header.includes(BACK), `${rel}: back link`);
  }
});

test('aria-current marks the page\'s own section, and only that', () => {
  const cases = { 'index.html': null, 'labs/index.html': 'Labs', 'labs/agent-space/story/index.html': 'Labs', 'updates/index.html': 'Notes &amp; updates', 'work-with-us/index.html': 'Work with us', 'partners/index.html': null, 'experiments/index.html': 'All results', 'journal/a-passing-pipeline.html': 'Notes &amp; updates', 'one-pager/index.html': 'Start here', 'methods/index.html': 'How we test', 'projects/ci-witness/index.html': null, 'evidence/index.html': null, 'find/index.html': null };
  for (const [rel, want] of Object.entries(cases)) {
    const nav = navOf(normalise(read(rel), rel));
    const marked = [...nav.matchAll(/<a\b[^>]*aria-current="page"[^>]*>([^<]*)<\/a>/g)].map(m => m[1]);
    assert.deepEqual(marked, want ? [want] : [], rel);
  }
  for (const rel of PAGE_FILES) assert.ok((navOf(normalise(read(rel), rel)).match(/aria-current/g) || []).length <= 1, rel);
});

test('links lead to the section pages, relative to the page; Work with us keeps its contact marker', () => {
  const nav = navOf(normalise(read('journal/a-passing-pipeline.html'), 'journal/a-passing-pipeline.html'));
  assert.equal(nav, '<nav aria-label="Main navigation"><details class="site-menu"><summary>Menu</summary><div class="site-menu-links"><a href="../one-pager/">Start here</a><a href="../#findings">Findings</a><a href="../labs/">Labs</a><a href="../experiments/">All results</a><a href="../journal/" aria-current="page">Notes &amp; updates</a><a href="../methods/">How we test</a><a href="../work-with-us/" data-contact-opened>Work with us</a></div></details><a href="../#projects">Tools</a></nav>');
  assert.match(navOf(normalise(read('index.html'), 'index.html')), /^<nav aria-label="Main navigation"><details[^>]*><summary>Menu<\/summary><div[^>]*><a href="one-pager\/">Start here<\/a><a href="#findings">Findings<\/a>/);
  assert.match(navOf(normalise(read('labs/agent-space/story/index.html'), 'labs/agent-space/story/index.html')), /<a href="\.\.\/\.\.\/\.\.\/journal\/">Notes &amp; updates<\/a>/);
  assert.doesNotMatch(nav, /partners\//, 'Partners is not in the header');
});

test('idempotent, alone and with the Find link of scripts/site-chrome.mjs in either order: one Find, last', () => {
  for (const rel of PAGE_FILES) {
    const src = read(rel);
    const once = normalise(src, rel);
    assert.equal(normalise(once, rel), once, `${rel}: normalise twice`);
    if (FIND_EXEMPT.has(rel)) continue;
    const up = '../'.repeat(rel.split('/').length - 1);
    const thenFind = addFindLink(once, up, rel);
    const findFirst = normalise(addFindLink(src, up, rel), rel);
    assert.equal(findFirst, thenFind, `${rel}: same result in either order`);
    for (const html of [thenFind, addFindLink(thenFind, up, rel), normalise(thenFind, rel)]) {
      assert.equal(html, thenFind, `${rel}: stable`);
      const got = labels(navOf(html));
      assert.equal(got.filter(l => l === 'Find').length, 1, `${rel}: one Find`);
      assert.equal(got.at(-1), 'Find', `${rel}: Find last`);
    }
  }
});

test('the Find page\'s own Find link, marked aria-current by scripts/site-chrome.mjs, is kept marked in either order', () => {
  const src = read('find/index.html');
  const marked = addFindLink(normalise(src, 'find/index.html'), '../', 'find/index.html', { current: true });
  assert.match(navOf(marked), /<a href="\.\.\/find\/" aria-current="page">Find<\/a><\/nav>$/);
  assert.equal(normalise(marked, 'find/index.html'), marked, 'normalising keeps the marked link verbatim, last');
  assert.equal(normalise(addFindLink(src, '../', 'find/index.html', { current: true }), 'find/index.html'), marked, 'same result in either order');
  assert.equal((navOf(marked).match(/aria-current/g) || []).length, 1, 'only Find is current there');
  assert.throws(() => normalise(marked.replace(' aria-current="page">Find', ' class="x">Find'), 'find/index.html'), /not of the form/);
});

test('the 404 page keeps its absolute links and its own Find, moved last', () => {
  const nav = navOf(normalise(read('404.html'), '404.html'));
  assert.ok([...nav.matchAll(/href="([^"]+)"/g)].every(([, href]) => href.startsWith(SITE_ORIGIN)), 'absolute links only');
  assert.match(nav, /<a href="https:\/\/odin-labs-ai\.github\.io\/odin-rnd\/find\/">Find<\/a><\/nav>$/);
});

test('every retired label is named with its destination and fate; nothing leaves a header unnamed', () => {
  assert.deepEqual([...RETIRED_LABELS.keys()].sort(), ['Experiments', 'Factory', 'Field notes', 'Open source', 'Partners', 'The floor', 'Updates']);
  // Every label on every committed page is canonical, retired (named here) or Find.
  const seen = new Set(PAGE_FILES.flatMap(rel => labels(navOf(read(rel)))));
  for (const text of seen) assert.ok(KNOWN_LABELS.has(text), text);
  for (const [text, retired] of RETIRED_LABELS) {
    const { to, reason } = retired;
    const targets = retiredTargets(retired);
    assert.ok(reason.length > 20, `${text} has a reason`);
    const pages = PAGE_FILES.filter(rel => labels(navOf(read(rel))).includes(text));
    assert.ok(pages.length > 0, `${text} is still on a committed page (else drop it from the table)`);
    for (const rel of pages) {
      const before = navOf(read(rel)).match(new RegExp(`<a href="([^"]*)"[^>]*>${text}</a>`))[1];
      // A page's link to itself ("./") leads to the page the table names.
      assert.ok(targets.some(target => before.endsWith(target)) || (before === './' && targets.some(target => rel.startsWith(target))), `${rel}: "${text}" led to ${targets.join(' or ')}`);
      const after = navOf(normalise(read(rel), rel));
      assert.ok(!labels(after).includes(text), `${rel}: "${text}" is replaced`);
      if (to) {
        const dest = DESTINATIONS.find(d => d.key === to);
        assert.ok(dest, `${text} -> ${to} is a canonical destination`);
        // The same page, or (Updates) a page that links it: then the reason names the address that stays live.
        assert.ok(targets.some(target => dest.path.endsWith(target)) || reason.includes(targets[0]), `${text} -> ${dest.label} leads to the same place, or its reason says where ${targets[0]} is reached`);
        assert.ok(after.includes(`href="${prefixOf(rel)}${dest.path}"`) && labels(after).includes(dest.label), `${rel}: "${text}" became "${dest.label}"`);
      } else {
        for (const target of targets) assert.equal(DESTINATIONS.some(d => d.path.endsWith(target)), false, `${text}: no canonical link leads to ${target}`);
        assert.match(reason, /\b(?:projects|methods|partners)\/|#findings/, `${text}: the reason names where its destination is reached now`);
      }
    }
  }
  // A retired label leading somewhere else is a destination the table does not account for: the build stops.
  const oldRel = PAGE_FILES.find(rel => labels(navOf(read(rel))).includes('Open source'));
  const old = read(oldRel);
  assert.throws(() => normaliseHeader(old.replace(/href="[^"]*#projects">Open source/, 'href="../somewhere/">Open source'), { relPrefix: prefixOf(oldRel) }), /does not account for/);
  assert.throws(() => normaliseHeader(old.replace(/href="[^"]*#floor">The floor/, 'href="../other/">The floor'), { relPrefix: prefixOf(oldRel) }), /does not account for/);
});

test('fails closed on a page it cannot place', () => {
  const page = read('updates/index.html');
  assert.throws(() => normaliseHeader('<html><body></body></html>', { relPrefix: '' }), /exactly one site header/);
  assert.throws(() => normaliseHeader(page.replace('</header>', '</header><header class="site-header"></header>'), { relPrefix: '../' }), /exactly one site header/);
  assert.throws(() => normaliseHeader(page.replace('</nav>', '</nav><nav aria-label="x"></nav>'), { relPrefix: '../' }), /exactly one navigation/);
  assert.throws(() => normaliseHeader(page.replace('>Updates</a>', '>Updates</a><a href="../x/">Something new</a>'), { relPrefix: '../' }), /does not know/);
  assert.throws(() => normaliseHeader(page.replace(/<a href="[^"]*"([^>]*)>Updates<\/a>/, '<a href="../elsewhere/"$1>Updates</a>'), { relPrefix: '../' }), /does not account for/);
  assert.throws(() => normaliseHeader(page.replace('</nav>', '<span>x</span></nav>'), { relPrefix: '../' }), /more than links/);
  assert.throws(() => normaliseHeader(page.replace('</nav>', '<a class="x" href="../find/">Find</a></nav>'), { relPrefix: '../' }), /not of the form/);
  assert.throws(() => normaliseHeader(page, { relPrefix: './' }), /prefix/);
  assert.throws(() => normaliseHeader(page, { relPrefix: 'https://example.com/' }), /prefix/);
  assert.throws(() => normaliseHeader(page, { relPrefix: '../', current: 'unknown' }), /Unknown header section/);
  // A second menu close (a doubled or nested menu) is not flattened away: what it leaves behind stops the build. The
  // extra close alone, with nothing else beside it, is what is refused (review be20adea item 29: a stray span would
  // stop the build by itself and so would hide a normaliser that dropped every close).
  const doubled = canonicalNav('').replace('</div></details>', '</div></details></div></details>');
  assert.equal(doubled.split('</div></details>').length - 1, 2, 'exactly the one extra close is planted');
  assert.throws(() => normaliseHeader(`<header class="site-header">${doubled}</header>`, { relPrefix: '' }), /holds more than links: "<\/div><\/details>"/);
  // A menu opener with its close missing is refused, not read as a flat list of links.
  const unclosed = canonicalNav('').replace('</div></details>', '');
  assert.ok(unclosed.includes('<details class="site-menu">') && !unclosed.includes('</details>'), 'the opener stays, its close is gone');
  assert.throws(() => normaliseHeader(`<header class="site-header">${unclosed}</header>`, { relPrefix: '' }), /opens "<details class="site-menu">.*" but never closes it/);
  assert.doesNotThrow(() => normaliseHeader(`<header class="site-header">${canonicalNav('')}</header>`, { relPrefix: '' }), 'one menu close is accepted');
});

test('a nav label written with another entity for "&" is read as the label it names, and unknown entities still stop the build', () => {
  assert.equal(labelText('Notes &amp; updates'), 'Notes & updates');
  assert.equal(labelText('Notes &#38; updates'), 'Notes & updates');
  assert.equal(labelText('Notes &#x26; updates'), 'Notes & updates');
  assert.equal(labelText('&quot;&lt;&gt;&#39;'), '"<>\'');
  assert.equal(labelText('&amp;lt;'), '&lt;', 'decoded once: a decoded "&" does not start a second entity');
  const nav = labels => `<header class="site-header"><nav aria-label="Main navigation"><a href="journal/">${labels}</a></nav></header>`;
  for (const written of ['Notes &#38; updates', 'Notes &#x26; updates']) {
    const out = normaliseHeader(nav(written), { relPrefix: '' });
    assert.deepEqual(labels(navOf(out)), CANONICAL, `${written}: accepted, then written canonically`);
  }
  assert.throws(() => normaliseHeader(nav('Notes &nbsp; updates'), { relPrefix: '' }), /does not know/);
  // Named entities are case-sensitive (review be20adea item 41): &aMp; is no entity, so the label is unknown and the
  // build stops; the legacy capitals HTML defines (&AMP;) and an upper-case hexadecimal x still read as "&".
  for (const unknown of ['Notes &aMp; updates', 'Notes &Amp; updates', 'Notes &amP; updates']) {
    assert.equal(labelText(unknown), unknown, `${unknown}: left as written`);
    assert.throws(() => normaliseHeader(nav(unknown), { relPrefix: '' }), /does not know/, unknown);
  }
  assert.equal(labelText('&LT;&GT;&QUOT;'), '<>"');
  for (const written of ['Notes &AMP; updates', 'Notes &#X26; updates']) {
    assert.equal(labelText(written), 'Notes & updates', written);
    assert.deepEqual(labels(navOf(normaliseHeader(nav(written), { relPrefix: '' }))), CANONICAL, `${written}: accepted, then written canonically`);
  }
});

test('HEADER_LABELS is the canonical destinations then Find: the one list built-page tests pin the header to', () => {
  assert.deepEqual(HEADER_LABELS, [...CANONICAL, 'Find']);
  assert.ok(Object.isFrozen(HEADER_LABELS));
});

test('no digit or number word enters a number-provenance page through the header or the footer links', () => {
  for (const d of [...DESTINATIONS, ...FOOTER_LINKS]) { assert.doesNotMatch(d.label + d.path, /\d/, d.label); assert.doesNotMatch(d.label, NUMBER_WORDS, d.label); }
  for (const rel of PAGES.filter(p => PAGE_FILES.includes(p))) {
    const header = normalise(read(rel), rel).match(/<header class="site-header[\s\S]*?<\/header>/)[0];
    assert.deepEqual(checkPage(rel, `<body>${header}</body>`, { readData: () => null, exists: () => true }), [], rel);
  }
  assert.ok(PAGES.some(p => PAGE_FILES.includes(p)), 'at least one provenance page is committed and checked here');
});

test('canonicalHeader is the header a rendered page gets: one header, one nav, normalising it changes nothing', () => {
  const page = `<body>${canonicalHeader('../', 'notes')}<main></main></body>`;
  assert.equal(normaliseHeader(page, { relPrefix: '../', current: 'notes' }), page);
  assert.equal(labels(navOf(page)).join('|'), CANONICAL.join('|'));
});

test('normaliseHeaders rewrites a built copy only, and leaves the committed field notes alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'site-header-'));
  try {
    const notes = PAGE_FILES.filter(rel => rel.startsWith('journal/'));
    const before = notes.map(read);
    for (const rel of ['index.html', '404.html', ...notes.slice(0, 3)]) cpSync(join('site', rel), join(dir, rel), { recursive: true });
    const counts = normaliseHeaders({ distDir: dir });
    assert.deepEqual(counts, { pages: 5, changed: 5, exempt: 0 });
    assert.deepEqual(normaliseHeaders({ distDir: dir }), { pages: 5, changed: 0, exempt: 0 }, 'idempotent on files');
    assert.deepEqual(notes.map(read), before, 'site/journal/*.html unchanged');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Partners moved to the footer: once in the site footer of every committed page, relative to the page, idempotent', () => {
  for (const rel of PAGE_FILES) {
    const src = read(rel);
    const out = addFooterLinks(normalise(src, rel), { relPrefix: prefixOf(rel), label: rel });
    const footers = out.match(/<footer class="site-footer[\s\S]*?<\/footer>/g) || [];
    if (!footers.length) { assert.equal(out, normalise(src, rel), `${rel}: no footer, nothing added`); continue; }
    assert.equal(footers.length, 1, rel);
    for (const { label, path } of FOOTER_LINKS) assert.equal(footers[0].split(`href="${prefixOf(rel)}${path}">${label}</a>`).length, 2, `${rel}: ${label} once in the footer`);
    assert.equal(addFooterLinks(out, { relPrefix: prefixOf(rel), label: rel }), out, `${rel}: idempotent`);
    // Only the footer changes.
    const at = out.indexOf('<footer class="site-footer');
    assert.equal(out.slice(0, at), normalise(src, rel).slice(0, at), `${rel}: nothing before the footer changes`);
  }
  assert.throws(() => addFooterLinks('<footer class="site-footer"></footer><footer class="site-footer"></footer>', { relPrefix: '' }), /at most one site footer/);
  assert.throws(() => addFooterLinks('<footer class="site-footer"><div></div></footer>', { relPrefix: './' }), /prefix/);
  assert.equal(addFooterLinks('<footer class="site-footer"><div><a href="x">X</a></div><span>v</span></footer>', { relPrefix: '../' }), '<footer class="site-footer"><div><a href="x">X</a><a href="../partners/">Partners</a></div><span>v</span></footer>');
  // `[ "]` after "site-footer" accepts the closing quote (class="site-footer">) and a space before another class
  // (class="site-footer wide">); a lookalike class name (site-footer-x) is not a site footer and is left alone.
  for (const open of ['<footer class="site-footer">', '<footer class="site-footer ">', '<footer class="site-footer dark-surface">']) {
    assert.equal(addFooterLinks(`${open}<div><a href="x">X</a></div></footer>`, { relPrefix: '' }), `${open}<div><a href="x">X</a><a href="partners/">Partners</a></div></footer>`, open);
  }
  const lookalike = '<footer class="site-footer-x"><div></div></footer>';
  assert.equal(addFooterLinks(lookalike, { relPrefix: '' }), lookalike);
});
