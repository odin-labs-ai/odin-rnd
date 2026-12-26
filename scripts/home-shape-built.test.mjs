// The shaped home on a disposable build (scripts/home-shape.mjs, run by scripts/build.mjs after foldJournal): links
// into the home land on something a visitor can see, the visible page is short, and the proof strip still passes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { agentGuide, demoCommands, demoPrompt, recordedDemo, renderLlms, unrecordedTools, witnessMeasures } from './agent-guide.mjs';
import { projects } from './witness-records.mjs';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { builtCopy } from './test-build.mjs';
import { toolGuide } from './tool-guide.mjs';
import { SITE_ORIGIN } from './site-header.mjs';
import { stripBlocks, stripTags } from './test-html-text.mjs';
import { checkSite } from './number-provenance.mjs';
import { FOLDS, FURTHER, HOME_CSS, HOME_JS, OPEN_ORDER } from './home-shape.mjs';
import { jargonIn, readable } from './home-plain-language.test.mjs';
import { idOf, openAround } from '../site/assets/home-fold.mjs';

// The experiment ledger still lives in the archive. Published tool anchors live in the open tools section.
const OPENED_BY_SCRIPT = ['all-experiments'];
// Keep the first read short. Limits and correction text are required disclosures and counted separately below.
// The former 720-word limit included a measured 158 words in Tools. Retain the remainder
// for the rest of the homepage and limit each tool's actionable summary independently.
const NON_DIRECTORY_WORDS = 562;
const WORDS_PER_TOOL = 48;
// The three measured answers under the hero (scripts/home-answers.mjs) have their own bound, as the tools do, so they
// never make room for more copy elsewhere. Each limit has its own bound, and the rest of the container (its heading)
// counts toward the rest of the page.
const WORDS_PER_ANSWER = 50;
const WORDS_PER_ANSWER_LIMIT = 60;
// Measured 74 on 3 November 2026: Lane B's /journal/ redirect (PR #173) removed 46 old #journal links,
// so the former >100 bound no longer describes links into the home.
const MIN_HOME_LINKS = 70;

const htmlFiles = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? htmlFiles(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : []);

/** The end of the element opening at `at`, matched to its own close tag. */
function elementEnd(html, at) {
  const name = /^<([a-z][a-z0-9]*)/i.exec(html.slice(at))[1];
  const tags = new RegExp(`<(/?)${name}\\b[^>]*>`, 'gi');
  tags.lastIndex = at;
  let depth = 0;
  for (let m; (m = tags.exec(html));) { depth += m[1] ? -1 : 1; if (depth === 0) return m.index + m[0].length; }
  throw new Error(`unclosed <${name}>`);
}

/** Offset ranges of every <details> element, nested ones included. */
const detailsRanges = html => [...html.matchAll(/<details\b/g)].map(m => [m.index, elementEnd(html, m.index)]);

/** The element whose start tag matches `open`, whole. */
const elementOf = (html, open) => { const at = html.search(open); assert.ok(at >= 0, String(open)); return html.slice(at, elementEnd(html, at)); };

/** `html` without every element whose start tag matches `open` (each matched to its own close tag). */
function without(html, open) {
  let out = html;
  for (let m = open.exec(out); m; m = open.exec(out)) out = out.slice(0, m.index) + ' ' + out.slice(elementEnd(out, m.index));
  return out;
}

const root = builtCopy();
const dist = join(root, 'dist');
const home = readFileSync(join(dist, 'index.html'), 'utf8');

test('both recorded links leave space between the label and date', () => {
  const tools = home.match(/<div class="entry-tools">([\s\S]*?)<\/div>/)[1];
  assert.equal([...tools.matchAll(/>Recorded\s*<time\b/g)].length, 2);
  const css = readFileSync(join(dist, HOME_CSS), 'utf8');
  assert.match(css, /#floor \.entry-tools a\s*\{[^}]*\bgap:\s*\.35em\s*[;}]/);
});

test('the built homepage exposes the featured study, tool directory, factory and findings outside the archive', () => {
  const main = home.slice(home.indexOf('<main'), home.indexOf('</main>'));
  const order = OPEN_ORDER.map(id => main.indexOf(`id="${id}"`));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), 'entrance, tools, factory and findings, in that order');
  assert.ok(main.indexOf('<nav class="home-further') > order.at(-1) && main.indexOf('<nav class="home-further') < main.indexOf('<details class="home-archive">'), 'further reading follows the findings before the archive');
  const projects = main.slice(main.indexOf('id="projects"'), main.indexOf('id="how-we-check"'));
  const rows = [...projects.matchAll(/<article\b[^>]*class="project-row[^"]*"[^>]*>[\s\S]*?<\/article>/g)];
  // An independent count first: a row dropped from both tool-guide.mjs and the page still fails here.
  assert.equal(rows.length, 15, 'the Tools section renders fifteen tool rows');
  assert.deepEqual(rows.map(([row]) => /data-tool="([^"]+)"/.exec(row)?.[1]), Object.keys(toolGuide));
  assert.match(projects, /href="#how-we-check"/, 'Tools links to the original factory');
  const factory = main.slice(main.indexOf('id="how-we-check"'), main.indexOf('id="findings"'));
  assert.match(factory, /class="factory-drawing" id="factory-model"/, 'the old preview URL now opens the one drawing');
  assert.equal((main.match(/class="factory-svg"/g) || []).length, 1);
  assert.doesNotMatch(main, /factory-studio\.webp|class="factory-scene"/, 'the retired illustrated exhibit is absent');
  const disclosures = detailsRanges(projects);
  for (const row of rows) {
    for (const marker of ['<h3', 'class="tool-definition"', 'class="tool-use"', 'class="tool-start"', 'class="tool-source"']) {
      const offset = row[0].indexOf(marker);
      assert.ok(offset >= 0, `each tool retains its ${marker}`);
      const position = row.index + offset;
      assert.ok(!disclosures.some(([start, end]) => start < position && position < end),
        `the tool’s ${marker} is available before opening its research notes`);
    }
  }
  assert.equal((main.match(/<details class="home-fold">/g) || []).length, FOLDS.length);
  for (const { summary } of FOLDS) assert.ok(main.includes(`<summary>${summary}<span aria-hidden="true">+</span></summary>`), summary);
  for (const { href } of FURTHER) assert.ok(main.includes(`<a href="${href}">`), href);
  // Only the home links them.
  for (const file of htmlFiles(dist)) {
    if (file === join(dist, 'index.html')) continue;
    const page = readFileSync(file, 'utf8');
    assert.ok(!page.includes(HOME_CSS) && !page.includes(HOME_JS), relative(dist, file));
  }
  assert.equal(home.split(`href="${HOME_CSS}"`).length, 2);
  assert.equal(home.split(`src="${HOME_JS}"`).length, 2);
});

test('every in-site link into the home targets an id that exists and is not hidden in a fold', () => {
  const ids = new Map([...home.matchAll(/\sid="([^"]*)"/g)].map(m => [m[1], m.index]));
  const folds = detailsRanges(home);
  const insideFold = id => folds.some(([a, b]) => ids.get(id) > a && ids.get(id) < b);
  const missing = [], hidden = new Set();
  let links = 0;
  for (const file of htmlFiles(dist)) {
    const page = readFileSync(file, 'utf8');
    const from = posix.dirname(relative(dist, file).split('\\').join('/'));
    for (const [, href] of page.matchAll(/\shref="([^"]*)"/g)) {
      if (/^[a-z]+:|^\/\//i.test(href) || !href.includes('#')) continue;
      const [path, fragment] = href.split('#');
      let target = posix.normalize(posix.join(from, path || posix.basename(relative(dist, file))));
      if (target === '.' || target.endsWith('/')) target = posix.join(target, 'index.html');
      if (target !== 'index.html' || !fragment) continue;
      links++;
      const id = decodeURIComponent(fragment);
      if (!ids.has(id)) missing.push(`${relative(dist, file)}: ${href}`);
      else if (insideFold(id)) hidden.add(id);
    }
  }
  assert.ok(links > MIN_HOME_LINKS, `links into the home were found (${links})`);
  assert.deepEqual(missing, []);
  for (const id of hidden) {
    const { target, folds, document } = domAround(home, id);
    assert.equal(openAround(document, id), target);
    assert.ok(folds.every(f => f.open), `#${id} opens through its enclosing disclosures`);
  }
  for (const id of ['floor', 'projects', 'project-nina', 'findings', 'how-we-check', 'home-further-title']) assert.ok(ids.has(id) && !insideFold(id), id);
  for (const id of ['updates', 'work-with-us', 'partner-tracks', 'agent-space', 'how-it-works', 'experiments', 'journal']) {
    assert.ok(ids.has(id) && insideFold(id), `#${id} remains reachable in the archive`);
  }
});

const homeMain = home.slice(home.indexOf('<main'), home.indexOf('</main>') + '</main>'.length);
const countWords = html => stripTags(html).split(/\s+/).filter(Boolean).length;

/**
 * The home's <main> as a visitor sees it without opening anything. `panel` names the agent panel's state:
 * 'closed' on the enhanced home (agent-door.mjs closes the panel and shows its trigger), 'inline' on the pages that
 * keep the panel open in the page (no JavaScript, a failed agent-door.mjs, or a browser without :modal).
 */
function unopened(panel) {
  let visible = stripBlocks(homeMain, ['script', 'style', 'svg']);
  // A disclosure that starts open (the agent panel's first choice) is read; every closed one is not.
  visible = without(visible, /<details\b(?![^>]*\sopen\b)[^>]*>/);
  if (panel === 'closed') {
    // On the enhanced home both dialogs are closed until requested.
    visible = stripBlocks(visible, ['dialog']);
  } else {
    // The film player is closed for every visitor. The agent panel stays open without its Copy/Close row, and the
    // trigger stays hidden: nothing un-hides either on these pages.
    visible = without(visible, /<dialog class="home-film-player"/);
    visible = without(visible, /<div class="agent-controls" hidden>/);
    visible = without(visible, /<button class="agent-open"[^>]*\shidden>/);
  }
  // Only the initially selected station is visible.
  visible = without(visible, /<article\b[^>]*\shidden>/);
  // The homepage's dated wording correction stands open on the methods page (methods/#homepage-wording); the hero keeps
  // one short link line to it (p.premise-correction), whose words are counted here like the rest of the hero.
  // Each finding's limit is left out by name for the same reason: a limit is shortened, never removed (PLAN B4), so its
  // words are not copy the short home may trim (scripts/lab-pages.mjs renderLabProof requires one per finding).
  visible = without(visible, /<p class="lab-limit">/);
  // The factory drawing's sr-only description (scripts/floor.mjs) sits beside the svg, not inside it, so a
  // sighted visitor never sees it; stripBlocks's svg exclusion above does not reach it, so it is excluded here.
  visible = without(visible, /<p class="sr-only">/);
  return visible;
}

/** `visible` without the three answers, each held to its bound; anything else in their container stays, and is counted. */
function withoutAnswers(visible) {
  const answers = elementOf(visible, /<div class="home-answers" id="answers">/);
  const items = answers.match(/<li>[\s\S]*?<\/li>/g) ?? [];
  assert.equal(items.length, 3, 'three answers');
  for (const words of items.map(countWords)) assert.ok(words <= WORDS_PER_ANSWER, `an answer shows ${words} words (bound ${WORDS_PER_ANSWER})`);
  return visible.replace(answers, () => items.reduce((left, item) => left.replace(item, ' '), answers));
}

test('nothing in the answers escapes a word bound: each answer, each limit, and any other copy beside them', () => {
  const limits = elementOf(homeMain, /<div class="home-answers" id="answers">/).match(/<p class="lab-limit">[\s\S]*?<\/p>/g);
  assert.equal(limits.length, 3, 'three limits');
  for (const words of limits.map(countWords)) assert.ok(words <= WORDS_PER_ANSWER_LIMIT, `a limit shows ${words} words (bound ${WORDS_PER_ANSWER_LIMIT})`);
  const visible = unopened('closed'), extra = 'word '.repeat(40);
  const grown = visible.replace('<div class="home-answers" id="answers">', open => `${open}<p>${extra}</p>`);
  assert.equal(countWords(withoutAnswers(grown)), countWords(withoutAnswers(visible)) + 40, 'a paragraph beside the answers counts');
  assert.throws(() => withoutAnswers(visible.replace('<p class="answer-text">', open => `${open}${extra}`)), /an answer shows/);
});

test('the enhanced home a visitor sees without opening anything is short: under the word bound and under a quarter of its words', () => {
  const visible = unopened('closed');
  const count = countWords;
  const words = count(visible);
  // Same sr-only exclusion as `visible` above (a sighted visitor never sees it either way); everything else that
  // opens on request (details, the unselected stations) still counts here, unlike in `visible`.
  const all = count(without(stripBlocks(homeMain, ['script', 'style', 'svg']), /<p class="sr-only">/));
  const directory = /<section class="projects content-section"[^>]*>[\s\S]*?<\/section>/.exec(visible)[0];
  const rest = count(withoutAnswers(visible.replace(directory, ' ')));
  assert.ok(rest < NON_DIRECTORY_WORDS, `${rest} visible words outside Tools and the answers (bound ${NON_DIRECTORY_WORDS})`);
  const checked = [];
  for (const [row, key] of directory.matchAll(/<article[^>]* data-tool="([^"]+)"[^>]*>[\s\S]*?<\/article>/g)) {
    assert.ok(count(row) <= WORDS_PER_TOOL, `${key} shows ${count(row)} words (bound ${WORDS_PER_TOOL})`);
    checked.push(key);
  }
  // Every tool row was held to its own bound: none skipped, none missing.
  assert.equal(checked.length, 15, `the per-tool bound checked fifteen rows (${checked.join(', ')})`);
  assert.deepEqual(checked, Object.keys(toolGuide));
  assert.ok(all > words * 4, `under a quarter of the home's words show unopened (${words} of ${all})`);
});

test('with the agent panel inline (no JavaScript, a failed agent-door.mjs, no :modal) the home stays short: the panel has its own bound and the rest keeps the word bound', () => {
  // These pages show the handoff that the enhanced home keeps behind its trigger. The panel is one actionable block, so
  // it gets the bound each tool row has (WORDS_PER_TOOL); everything else is held to the same
  // NON_DIRECTORY_WORDS as the enhanced home, so the panel never makes room for more copy elsewhere. Elements that
  // app.js may show (the drawing's two buttons, the station-unavailable note) count here as on the enhanced home; a
  // visitor without JavaScript never sees them, so that view has fewer words than this one.
  const visible = unopened('inline');
  const panel = /<dialog open id="agent-panel"[^>]*>[\s\S]*?<\/dialog>/.exec(visible)?.[0];
  assert.ok(panel, 'the inline view counts the open agent panel');
  const panelWords = countWords(panel);
  assert.ok(panelWords <= WORDS_PER_TOOL, `the inline agent panel shows ${panelWords} words (bound ${WORDS_PER_TOOL})`);
  const directory = /<section class="projects content-section"[^>]*>[\s\S]*?<\/section>/.exec(visible)[0];
  const rest = countWords(withoutAnswers(visible.replace(directory, ' ').replace(panel, ' ')));
  assert.ok(rest < NON_DIRECTORY_WORDS, `${rest} visible words outside Tools, the answers and the inline panel (bound ${NON_DIRECTORY_WORDS})`);
});

test('the factory drawing cannot regain an image-role ancestor, and Private studies cannot lose its name or regain a nested landmark', () => {
  // role="img" requires an element to have no focusable descendants (axe nested-interactive); the drawing holds
  // 14 real <a href> station links. A check of only the svg's own opening tag would miss role="img" coming back
  // one level in instead - e.g. on <g id="factory-geometry">, which alone still holds 7 of the 14 anchors. The
  // attribute string role="img" has never had a legitimate use anywhere else on this page (the hero's <img> is a
  // different tag, not this attribute), so its reappearance ANYWHERE on the built home page - not only on the
  // svg's own tag - is exactly the regression this guards against.
  assert.doesNotMatch(home, /role="img"/, 'role="img" never reappears anywhere on the built home page');
  const svgMatch = /<svg class="factory-svg"[^>]*>/.exec(home);
  const svgOpen = svgMatch[0];
  assert.match(svgOpen, /role="presentation"/, 'the drawing itself is role="presentation"');
  const svgBlock = home.slice(svgMatch.index, elementEnd(home, svgMatch.index));
  assert.ok((svgBlock.match(/<a data-floor-station=/g) ?? []).length >= 7, 'the 7 station-geometry links are still inside the drawing');
  assert.ok((svgBlock.match(/<a data-floor-pick=/g) ?? []).length >= 7, 'the 7 station-pick links are still inside the drawing');
  // Prove the guard actually discriminates: role="img" reintroduced on the svg's own tag, or one level in on the
  // geometry group alone, both fail the same assertion the real page is held to above.
  for (const regressed of [
    svgOpen.replace('role="presentation"', 'role="img" aria-labelledby="floor-title floor-description"'),
    '<g id="factory-geometry" role="img">',
  ]) assert.throws(() => assert.doesNotMatch(regressed, /role="img"/), `${regressed} would fail this guard`);
  // The drawing's description survives as real, accessible page text - not only inside the now-presentational svg.
  assert.match(home, /<p class="sr-only">Odin software factory, conceptual assembly drawing\./, 'the drawing keeps a real text description');

  // landmark-complementary-is-top-level: an <aside> nested inside the hero <section> is the regression this
  // guards. A role alone is not a name: aria-labelledby must still point to a heading that actually exists with
  // that id and text, or the group has no accessible name even with the role present.
  const cardOpen = /<(?:aside|div) class="private-study"[^>]*>/.exec(home)[0];
  assert.match(cardOpen, /^<div\b/, 'Private studies is a <div>, not an <aside>');
  assert.match(cardOpen, /role="group"/, 'Private studies keeps a named-group role');
  assert.match(cardOpen, /aria-labelledby="private-study-title"/, 'Private studies points to its heading as its accessible name');
  assert.match(home, /<h2 id="private-study-title">Private studies<\/h2>/, 'that heading still exists, with that id and that text');
  for (const regressed of [
    cardOpen.replace('<div class="private-study" role="group"', '<aside class="private-study"'),
    cardOpen.replace(' aria-labelledby="private-study-title"', ''),
  ]) {
    assert.throws(() => {
      assert.match(regressed, /^<div\b/);
      assert.match(regressed, /aria-labelledby="private-study-title"/);
    }, `${regressed} would fail this guard`);
  }
});

test('the proof strip still passes the number-provenance check, and the new words are plain', () => {
  assert.deepEqual(checkSite(dist, [], root), [], 'HOME_PROOF');
  const nav = home.slice(home.indexOf('<nav class="home-further'), home.indexOf('</nav>', home.indexOf('<nav class="home-further')));
  const summaries = [...home.matchAll(/<details class="home-fold"><summary>([^<]*)</g)].map(m => m[1]);
  const words = `${stripTags(nav)} ${summaries.join(' ')}`;
  assert.doesNotMatch(words, /\p{Nd}/u, 'no digit in the new words');
  assert.doesNotMatch(words, /\bevery\b/i);
  assert.deepEqual(jargonIn(readable(nav + summaries.join(' '))), []);
});

/** A minimal stand-in for the built home's DOM around `id`: the target and every <details> around it, outermost first,
 *  each read from the real built HTML, with the tag and class the opener and this test look at. */
function domAround(html, id) {
  const at = html.indexOf(` id="${id}"`);
  const chain = detailsRanges(html).filter(([a, b]) => a < at && at < b).sort((x, y) => x[0] - y[0])
    .map(([a]) => ({ tag: 'details', cls: /^<details\b[^>]*\sclass="([^"]*)"/.exec(html.slice(a))?.[1] ?? '', open: /^<details\b[^>]*\sopen\b/.test(html.slice(a)) }));
  let parent = null;
  const nodes = [...chain, { tag: 'target' }].map(n => (parent = { ...n, parentElement: parent }));
  for (const n of nodes) n.closest = function (sel) { for (let x = this; x; x = x.parentElement) if (x.tag === sel) return x; return null; };
  const target = nodes.at(-1);
  return { target, folds: nodes.slice(0, -1), document: { getElementById: want => (want === id && at >= 0 ? target : null) } };
}

test('the opener, run on the built home, opens every fold around each named target, and nothing around a visible one', () => {
  for (const id of OPENED_BY_SCRIPT) {
    const { target, folds, document } = domAround(home, id);
    assert.ok(folds.length >= 1 && folds.every(f => !f.open), `#${id} starts inside closed folds`);
    assert.ok(folds.some(f => f.cls === 'home-fold'), `#${id} is inside a home fold`);
    assert.equal(openAround(document, idOf(`#${id}`)), target, `#${id} is found`);
    assert.ok(folds.every(f => f.open), `#${id}: every fold around it is open`);
  }
  for (const id of ['floor', 'projects', 'project-nina', 'findings', 'how-we-check', 'home-further-title']) {
    const { folds, document } = domAround(home, id);
    assert.equal(folds.length, 0, `#${id} is outside every fold`);
    assert.ok(openAround(document, id), `#${id} is found and needs nothing opened`);
  }
});

test('the methods page: every fragment link resolves in the built site, and its experiment-list links land on a list', () => {
  const page = readFileSync(join(dist, 'methods', 'index.html'), 'utf8');
  const unresolved = [];
  for (const [href, path, fragment] of [...page.matchAll(/\shref="([^"#]*)#([^"]+)"/g)].map(m => [`${m[1]}#${m[2]}`, m[1], m[2]])) {
    if (/^[a-z]+:|^\/\//i.test(path)) continue;
    let file = posix.normalize(posix.join('methods', path || 'index.html'));
    if (file === '.' || file.endsWith('/') || !/\.[a-z]+$/.test(file)) file = posix.join(file, 'index.html');
    const target = readFileSync(join(dist, file), 'utf8');
    if (!target.includes(` id="${decodeURIComponent(fragment)}"`)) unresolved.push(href);
  }
  assert.deepEqual(unresolved, []);
  // The button leads to the experiments page's list; the in-text link to the home's list, which the opener unfolds.
  assert.ok(page.includes('<a class="button button-primary" href="../experiments/#every-experiment">Every experiment and its status</a>'));
  assert.ok(readFileSync(join(dist, 'experiments', 'index.html'), 'utf8').includes('id="every-experiment"'));
  assert.ok(page.includes('<a href="../#all-experiments">the experiment list</a>'));
  assert.ok(OPENED_BY_SCRIPT.includes('all-experiments'));
});

test('the archive rests closed below the findings and the short list of next reads', () => {
  const at = home.indexOf('<details class="home-archive"><summary>Earlier work and project notes</summary>');
  const end = elementEnd(home, at);
  const archive = home.slice(at, end);
  for (const id of ['journal', 'work-with-us']) assert.ok(archive.includes(`id="${id}"`));
  assert.ok(!archive.includes('id="findings"'));
  assert.ok(home.indexOf('id="home-further-title"') < at);
});

test('the publication standard retains the original dated homepage correction, open, and the home links it', () => {
  const methods = readFileSync(join(dist, 'methods/index.html'), 'utf8');
  // Open by default: the standard asks that a correction stay visible ("Correct an overstatement where it appeared").
  assert.match(methods, /<details id="homepage-wording" open>/, 'the moved correction stands open');
  const block = /<details id="homepage-wording"[^>]*>([\s\S]*?)<\/details>/.exec(methods)[1];
  const paragraphs = block.slice(block.indexOf('</summary>') + '</summary>'.length);
  // Resolve the moved fragment link back to its original path before checking the historical text.
  const original = paragraphs.replace('href="#publication-standard"', 'href="methods/#publication-standard"');
  assert.equal(createHash('sha256').update(original).digest('hex'), '254ec433ef524686ad35e8963baaf879b2139eaefc87b4e549fa35f56dd4df29');
  // The correction text lives once, on the methods page; the homepage hero, which it corrects, links it in one short line,
  // dated in words and digit-free, visible without opening anything.
  assert.doesNotMatch(home, /factory-correction|id="homepage-wording"/);
  const hero = home.slice(home.indexOf('id="floor"'), home.indexOf('id="projects"'));
  const line = /<p class="premise-correction"><a href="methods\/#homepage-wording">([^<]+)<\/a><\/p>/.exec(hero);
  assert.ok(line, 'the hero links the correction on the methods page');
  assert.match(line[1], /\bcorrected\b/i);
  assert.match(line[1], /\bNovember\b/, 'dated in words');
  assert.doesNotMatch(line[1], /\p{Nd}/u, 'no digit');
  assert.ok(!detailsRanges(hero).some(([a, b]) => a < line.index && line.index < b), 'the link line is not inside a fold');
});

test('the built home reads plain-first: the hero, tools, the factory, measured results, then the archive', () => {
  const main = home.slice(home.indexOf('<main'), home.indexOf('</main>'));
  const at = key => main.indexOf(key);
  const order = ['id="hero-title"', 'Run a closed-door study', 'id="projects"', 'id="how-we-check"', 'The software factory', 'class="factory-drawing"', 'class="station-compartment"', 'class="factory-boundary"', 'id="findings"', 'id="updates"'].map(at);
  assert.ok(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), `in order: ${order.join(', ')}`);
  // Nothing of the drawing or the station panel sits in the hero any more.
  const hero = main.slice(at('id="floor"'), elementEnd(main, main.lastIndexOf('<section', at('id="floor"'))));
  assert.doesNotMatch(hero, /factory-drawing|station-compartment|factory-boundary|domain-cannot-import-app/);
});

test('the entrance opens with the film, then the three answers, the measured result and private study', () => {
  const hero = home.slice(home.indexOf('id="floor"'), home.indexOf('id="projects"'));
  assert.ok(!hero.includes('<form role="search"'), 'site navigation supplies the search path');
  assert.ok(hero.includes('src="assets/home-film/audit-chain.webp"'));
  assert.ok(hero.includes('data-film-src="assets/home-film/inside-odin.mp4"'));
  const film = readFileSync(join(dist, 'assets/home-film/inside-odin.mp4'));
  assert.ok(film.length <= 2_400_000, `autoplay film exceeds the mobile budget at ${film.length} bytes`);
  assert.equal(createHash('sha256').update(film).digest('hex'), '00847f098029f6226b17b996f5db3756f3cf5d7834c005a93ff0a447a107f9c3');
  // Phones (up to 800 CSS pixels wide) autoplay the 1280x720 copy instead (assets/home-film.mjs).
  assert.ok(hero.includes('data-film-phone-src="assets/home-film/inside-odin-720.mp4"'));
  const phoneFilm = readFileSync(join(dist, 'assets/home-film/inside-odin-720.mp4'));
  assert.ok(phoneFilm.length <= 1_200_000, `the phone film exceeds its budget at ${phoneFilm.length} bytes`);
  assert.equal(createHash('sha256').update(phoneFilm).digest('hex'), '4b18b18002426c8f5b655d843d96a259c9113b5b113554542602b3cfe0dbbe36');
  assert.ok(hero.includes('href="#answers"'));
  const order = ['class="film-entrance"', 'id="answers"', 'id="tool-results"', 'Blueprint Conformance Engine', 'Test Witness', 'class="private-study"'].map(token => hero.indexOf(token));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])));
  const entranceAt = home.indexOf('<div class="film-entrance"');
  assert.ok(entranceAt >= 0 && elementEnd(home, entranceAt) <= home.indexOf('<div class="home-answers" id="answers">'), 'the answers follow the closed entrance');
  assert.ok(home.indexOf('class="failover-figure"') > home.indexOf('id="findings"'));
  assert.ok(hero.includes('href="partners/#closed-door"'));
  const { runs } = JSON.parse(readFileSync(join(dist, 'data/experiments.json')));
  const run = runs.find(r => r.id === 'module-layering');
  assert.ok(hero.includes(`GREEN ${run.cleanScore} <span>/</span> RED ${run.driftScore}`));
  const { metrics } = JSON.parse(readFileSync(join(dist, 'data/witnesses/test-witness.json')));
  const count = metrics.find(m => m.id === 'defects-detected');
  assert.ok(hero.includes(`${count.numerator} of ${count.denominator} defects caught`));
  assert.match(hero, /<button class="film-motion" type="button" hidden>/);
  assert.doesNotMatch(hero, /<video[^>]*autoplay/, 'without JavaScript only the poster loads');
});

test('the agent handoff is readable before JavaScript and discoverable without rendering', () => {
  const panel = /<dialog open id="agent-panel"[^>]*>([\s\S]*?)<\/dialog>/.exec(home)[1];
  assert.match(home, /<button class="agent-open"[^>]*aria-controls="agent-panel" hidden>Send to your agent<\/button>/);
  assert.match(panel, /<label for="agent-prompt">Paste this into Claude, Codex or Cursor:<\/label>/);
  assert.match(panel, /<textarea id="agent-prompt"[^>]* readonly>Read https:\/\/research\.odin-labs\.ai\/llms\.txt and tell me which Odin tool fits my repo\.<\/textarea>/);
  assert.match(panel, /<div class="agent-controls" hidden>/);
  // Two choices of one native accordion: usable without JavaScript, the first one open.
  assert.deepEqual([...panel.matchAll(/<details name="agent-job"( open)?>\s*<summary>([^<]+)<\/summary>/g)].map(([, open, label]) => [Boolean(open), label]),
    [[true, 'Which tool fits my repo?'], [false, 'Show me a check catching a planted bug']]);
  // Each choice holds one prompt, its own, with one Copy button and one status line: the script pairs them by choice.
  const choices = [...panel.matchAll(/<details name="agent-job"[^>]*>([\s\S]*?)<\/details>/g)].map(([, choice]) => choice);
  assert.deepEqual(choices.map(choice => [...choice.matchAll(/<textarea id="([^"]+)"/g)].map(([, id]) => id)), [['agent-prompt'], ['agent-demo-prompt']]);
  for (const choice of choices) for (const part of [/<textarea\b/g, /\bagent-copy\b/g, /\brole="status"/g]) assert.equal(choice.match(part)?.length, 1, String(part));
  assert.match(panel, /For agents: <a href="llms\.txt">llms\.txt<\/a> · <a href="agents\.json">agents\.json<\/a>/);
  assert.match(home, /<link rel="alternate" type="text\/plain" href="llms.txt" title="Site summary for agents">/);
  // No flash: pages that can enhance hide the inline panel before first paint; a failed module reveals it again.
  const head = home.slice(0, home.indexOf('</head>'));
  const gate = head.indexOf("document.documentElement.classList.add('agent-door-js')");
  assert.ok(gate > 0 && gate < head.indexOf('<link rel="stylesheet"'), 'the classic head script runs before any stylesheet, so it never waits for CSS');
  assert.ok(gate < head.indexOf('assets/agent-door.mjs'), 'the classic head script runs before the module tag');
  assert.match(head, /<script>if \(typeof HTMLDialogElement === 'function' && 'showModal' in HTMLDialogElement\.prototype && 'noModule' in HTMLScriptElement\.prototype && CSS\.supports\('selector\(:modal\)'\)\) document\.documentElement\.classList\.add\('agent-door-js'\);<\/script>/);
  assert.match(head, /<script type="module" src="assets\/agent-door\.mjs" onerror="document\.documentElement\.classList\.remove\('agent-door-js'\)"><\/script>/);
  const css = readFileSync(join(dist, 'assets/home.css'), 'utf8');
  assert.match(css, /\.agent-door-js #agent-panel:not\(:modal\) \{ display: none; \}/);
  // Inline, the panel follows the film entrance instead of sitting in it, so it never makes the hero taller (which
  // pushed the heading under the pause button), and the film link stays visible above it instead of an empty row.
  const entrance = home.indexOf('<div class="film-entrance"');
  const panelAt = home.indexOf('<dialog open id="agent-panel"');
  assert.ok(entrance > 0 && panelAt > elementEnd(home, entrance), 'the agent panel follows the film entrance, outside it');
  assert.ok(panelAt < home.indexOf('<dialog class="home-film-player"'), 'the agent panel comes before the film player');
  assert.match(css, /html:not\(\.agent-door-js\) #floor \.watch-film \{ visibility: visible !important; \}/);
});

test('the planted-bug job is one text everywhere, asks before installing, and its example is the committed receipt', () => {
  const panel = /<dialog open id="agent-panel"[^>]*>([\s\S]*?)<\/dialog>/.exec(home)[1];
  const text = html => html.replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
  assert.equal(text(/<textarea id="agent-demo-prompt"[^>]* readonly>([^<]*)<\/textarea>/.exec(panel)[1]), demoPrompt);
  assert.equal(JSON.parse(readFileSync(join(dist, 'agents.json'), 'utf8')).demo.prompt, demoPrompt);
  assert.ok(readFileSync(join(dist, 'llms.txt'), 'utf8').includes('```text\n' + demoPrompt + '\n```'));
  assert.match(panel, /<label for="agent-demo-prompt">Needs git and Node 22 with npx, and downloads the whole public odin-rnd repository, which can be slow on a weak connection\./);
  assert.match(demoPrompt, /starts with v22/);
  const ask = demoPrompt.indexOf('Before you download or install anything, tell me what you will run and that it downloads the whole public odin-rnd repository, films and data included, which can be slow on a weak connection. Then wait for my yes.');
  assert.ok(ask > 0 && demoCommands.every(command => demoPrompt.indexOf(command) > ask), 'it asks before the first command');
  // The size warning is true: a plain clone of the whole repository, which holds the films and the data.
  assert.equal(demoCommands[0], 'git clone --depth 1 https://github.com/odin-labs-ai/odin-rnd');
  assert.ok(readFileSync(join(dist, 'llms.txt'), 'utf8').includes('It downloads the whole public odin-rnd repository, films and data included, which can be slow on a weak connection.'));
  for (const folder of ['site/assets/home-film', 'site/data']) assert.ok(readdirSync(folder).length > 0, folder);
  // The commands are the tool's own: its pinned pnpm and its demo script.
  const tool = JSON.parse(readFileSync('tools/agent-checks-mcp/package.json', 'utf8'));
  assert.ok(demoCommands.includes(`npx --yes ${tool.packageManager} install --frozen-lockfile`));
  assert.ok(demoCommands.at(-1).startsWith(tool.scripts.demo + ' --task '));
  // The example: every line and its time come from the receipt.
  const recorded = recordedDemo();
  const [, datetime, shown] = /<time datetime="([^"]+)">([^<]+)<\/time>/.exec(panel);
  assert.equal(datetime, recorded.recordedAt);
  const at = new Date(recorded.recordedAt);
  const part = options => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...options }).format(at);
  assert.equal(shown, `${part({ day: 'numeric', month: 'long', year: 'numeric' })}, ${part({ hour: '2-digit', minute: '2-digit' })} UTC`);
  const lines = run => [...run.checks.map(({ id, status }) => status.padEnd(8) + id), 'verdict: ' + run.verdict].join('\n');
  assert.deepEqual([...panel.matchAll(/<h4>([^<]*)<\/h4>\s*<pre>([^<]*)<\/pre>/g)].map(([, app, output]) => [app, text(output)]),
    [['Correct app', lines(recorded.correctApp)], ['Same app, one planted bug', lines(recorded.plantedBug)]]);
  // What the bug is comes from the demo app's own list of defects; how the run ended, from the receipt.
  assert.match(readFileSync('tools/agent-checks-mcp/fixtures/reference-server.mjs', 'utf8'), /^  rownumber: 'top-conversations rank is the position \(1, 2, 3, 4\): ties do not share a rank',$/m);
  const receipt = readFileSync(recorded.receiptUrl.split('/blob/main/')[1], 'utf8');
  assert.match(receipt, /^=== reference app with defect "rownumber": /m);
  assert.match(receipt, /^demo: as expected \(/m);
  assert.ok(panel.includes(`<p>The planted bug: chats with the same number of messages do not share a rank. The demo ended “as expected”, with exit code ${recorded.exitCode}.</p>`));
  assert.ok(panel.includes(`href="${recorded.receiptUrl}"`));
  assert.ok(receipt.includes(recorded.recordedAt), 'the linked file is the receipt');
});

test('both agent guides cite the dated measurements in the published data, in directory order', () => {
  const read = file => readFileSync(join(dist, file), 'utf8');
  const guide = JSON.parse(read('agents.json'));
  const markdown = read('llms.txt');
  const lines = markdown.split('\n').filter(line => line.startsWith('- '));
  // Only the named tools can appear as quickstarts while they lack a witness record.
  assert.deepEqual([...unrecordedTools].sort(),
    ['agent-checks-mcp', 'agent-trace-replay', 'pgvector-filter-recall', 'recommendation-tracker', 'search-settle-meter', 'verify-before-done-search']);
  for (const key of unrecordedTools) assert.equal(toolGuide[key]?.group, 'Odin tools', key);
  // A synthetic witness without a measure stops the build. With a measure, the tool moves from the quickstarts
  // to the dated results in both guides.
  const experiments = JSON.parse(read('data/experiments.json'));
  const witnesses = projects.map(key => JSON.parse(read(`data/witnesses/${key}.json`)));
  for (const key of unrecordedTools) {
    if (witnesses.some(record => record.project === key)) continue;
    const record = { project: key, completedAt: '2026-12-09T00:00:00Z', metrics: [{ id: 'transition-check', numerator: 1, denominator: 2 }] };
    const had = Object.hasOwn(witnessMeasures, key), prior = witnessMeasures[key];
    if (!had) {
      assert.throws(() => agentGuide(experiments, [...witnesses, { project: key, metrics: [] }], guide.generatedAt),
        new RegExp(`the witness measure for tool '${key}' is missing`), key);
    }
    witnessMeasures[key] = ['transition-check', 'transition checks passed'];
    try {
      const synthetic = agentGuide(experiments, [...witnesses, record], guide.generatedAt);
      const listed = synthetic.tools.find(tool => tool.name === toolGuide[key].title);
      assert.ok(!synthetic.quickstarts.some(tool => tool.name === listed?.name), key);
      assert.equal(listed?.latestResult.recordedAt, record.completedAt, key);
      assert.equal(listed?.latestResult.text, '1 of 2 transition checks passed.', key);
      const row = `- [${listed.name}](${listed.url}): ${listed.checks} [Recorded ${record.completedAt}](${listed.latestResult.dataUrl}): 1 of 2 transition checks passed.`;
      assert.ok(renderLlms(synthetic).split('\n').includes(row), key);
    } finally {
      if (had) witnessMeasures[key] = prior; else delete witnessMeasures[key];
    }
  }
  // The expected list follows the same rule as the guide, from the loaded witness records.
  const tools = Object.entries(toolGuide)
    .filter(([key, tool]) => tool.group === 'Odin tools' && !(unrecordedTools.has(key) && !witnesses.some(record => record.project === key)))
    .map(([, tool]) => tool);
  assert.deepEqual(guide.tools.map(tool => tool.name), tools.map(tool => tool.title));
  const quickstarts = Object.entries(toolGuide)
    .filter(([key]) => unrecordedTools.has(key) && !witnesses.some(record => record.project === key))
    .map(([, tool]) => ({ name: tool.title, url: guide.site + tool.startHref, checks: tool.what + ' ' + tool.use }));
  assert.deepEqual(guide.quickstarts, quickstarts);
  if (quickstarts.length) {
    const quickstartSection = markdown.split('## Tool quickstarts\n\n')[1]?.split('\n\n## ')[0];
    assert.equal(quickstartSection, quickstarts.map(({ name, url, checks }) => `- [${name}](${url}): ${checks}`).join('\n'));
  }
  for (const { name, url } of quickstarts) {
    const [page, anchor] = url.slice(guide.site.length).split('#');
    assert.ok(anchor && read(page + 'index.html').includes(`id="${anchor}"`), name);
  }
  assert.ok(markdown.startsWith('# Odin Labs R&D\n\n> ' + guide.summary));
  assert.ok(Number.isFinite(Date.parse(guide.generatedAt)));
  // The expected metric of each published witness tool, pinned here independently of the guide's own table.
  const metricIds = { 'Test Witness': 'defects-detected', 'Migration Witness': 'declared-preservation', 'CI Witness': 'controlled-corrections' };
  // Known-red: a guide table that points a published tool at another metric fails here.
  assert.deepEqual(Object.fromEntries(projects.map(key => [toolGuide[key].title, witnessMeasures[key]?.[0]])), metricIds);
  // A tool's witness result must come from that tool's own record: the record's project is the tool's key.
  const citesOwnRecord = (tool, record) => record.project === Object.keys(toolGuide).find(key => toolGuide[key].title === tool.name);
  const witnessCited = guide.tools.filter(tool => tool.latestResult.dataUrl.includes('data/witnesses/'));
  assert.ok(witnessCited.length >= 2, 'at least two tools cite witness records');
  // Known-red: two tools that cite each other's records fail the tie.
  const recordOf = tool => JSON.parse(read(tool.latestResult.dataUrl.slice(guide.site.length)));
  assert.equal(citesOwnRecord(witnessCited[0], recordOf(witnessCited[1])), false);
  assert.equal(citesOwnRecord(witnessCited[1], recordOf(witnessCited[0])), false);
  for (const [i, tool] of guide.tools.entries()) {
    const { text, dataUrl, recordedAt } = tool.latestResult;
    assert.ok(dataUrl.startsWith(guide.site + 'data/'));
    const record = JSON.parse(read(dataUrl.slice(guide.site.length)));
    assert.equal(recordedAt, record.completedAt);
    let numbers;
    if (tool.name === 'Blueprint Conformance Engine') {
      const run = record.runs.find(run => run.id === 'module-layering');
      numbers = [run.cleanScore, run.driftScore];
    } else if (tool.name === 'Odin R&D experiment runner') {
      numbers = [record.runs.filter(run => run.passed).length, record.runs.length];
    } else {
      assert.ok(citesOwnRecord(tool, record), tool.name);
      const metric = record.metrics.find(metric => metric.id === metricIds[tool.name]);
      numbers = [metric.numerator, metric.denominator];
    }
    assert.deepEqual(text.match(/\d+/g).map(Number), numbers, tool.name);
    assert.equal(lines[i], `- [${tool.name}](${tool.url}): ${tool.checks} [Recorded ${recordedAt}](${dataUrl}): ${text}`);
  }
  for (const url of [guide.studies.closedDoor, guide.studies.contact, guide.methods, guide.source, guide.licence]) {
    assert.ok(markdown.includes(`](${url}):`));
  }
  assert.match(read('robots.txt'), /User-agent: \*\s+Allow: \/\s/);
  // The guide names the research host in every build; the sitemap names the build's own origin (the branded build
  // moves it to the research host as well).
  assert.equal(guide.site, 'https://research.odin-labs.ai/');
  assert.doesNotMatch(markdown + read('agents.json'), /odin-labs-ai\.github\.io/);
  const buildOrigin = process.env.RND_PUBLIC_DOMAIN ? guide.site : SITE_ORIGIN;
  for (const file of ['agents.json', 'llms.txt']) assert.ok(read('sitemap.xml').includes(buildOrigin + file + '</loc>'));
});

test('the source edition describes the historical recordings in the checkout', () => {
  // CI regenerates its working records. The source edition must describe the ones committed with it.
  const record = path => JSON.parse(execFileSync('git', ['show', 'HEAD:site/data/' + path], { encoding: 'utf8' }));
  const source = JSON.parse(readFileSync('site/agents.json', 'utf8'));
  const expected = agentGuide(record('experiments.json'), projects.map(key => record(`witnesses/${key}.json`)), source.generatedAt);
  assert.deepEqual(source, expected);
  assert.equal(readFileSync('site/llms.txt', 'utf8'), renderLlms(expected));
});
