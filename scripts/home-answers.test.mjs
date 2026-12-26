// The home page's three measured answers (scripts/home-answers.mjs), and what "How we test" and the experiment list say
// about the same studies: the listed figures are on the home page and, as counts, on the page it links to (a gap is
// checked as the two counts it comes from); a record whose figures are not the ones the words were written for stops
// the build; and the two pages agree on what is mixed and what was not pre-registered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { HOME_ANSWERS_MARKER, fillHomeAnswers, homeAnswers, readAnswerRecords } from './home-answers.mjs';
import { stripBlocks, stripTags, untilStable } from './test-html-text.mjs';
import { builtCopy } from './test-build.mjs';
import { PREREG_KIND } from './updates.mjs';

const records = readAnswerRecords();
const words = html => stripTags(html).replace(/\s+/g, ' ');

/** A page's text without comments, head, scripts, styles, drawings and attributes; no space before punctuation. Text that
 *  the page hides in another way (a hidden attribute, a style rule, a closed fold) is still in it. */
const pageText = html => words(stripBlocks(untilStable(html, /<!--[\s\S]*?-->/g, ' '), ['head', 'script', 'style', 'svg'])).replace(/ ([:;,.])/g, '$1');
const literal = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** `phrase` as whole words and numbers; "…" stands for the rest of one part of a row, up to its semicolon. */
const finder = phrase => new RegExp(`(?<![\\w.])${phrase.split('…').map(literal).join('(?![\\w%]|[.,]\\d)[^;]*; ')}(?![\\w%]|[.,]\\d)`, 'g');
const shows = (text, phrase) => finder(phrase).test(text);
/** `text` once per number in `phrase`, with that number changed everywhere the phrase stands. */
const alterations = (text, phrase) => phrase.split('…').flatMap(part => [...part.matchAll(/\d+/g)].map(({ index }) =>
  text.replace(finder(phrase), found => found.replace(part, () => `${part.slice(0, index)}1${part.slice(index)}`))));

/** The figures and date each home answer prints, and the labelled words its linked page uses for the same ones. */
const SAME_FIGURES = [
  {
    question: 'Does paying more for an AI code reviewer catch more bugs?', href: 'labs/review/',
    verdict: 'No clear gain in this test.', limit: 'We chose the changes, from our own private code. Each model reviewed each change twice. One model’s two runs differed by 5, more than the gap of 2 here. The other two models scored 30 and 26. On changes with no known bug, every model scored at least 30 false alarms in 60 reviews.',
    home: ['most expensive of 4 models', 'in 31 of 60 reviews; the cheapest in 29 of 60', 'two runs differed by 5, more than the gap of 2', 'other two models scored 30 and 26', 'at least 30 false alarms in 60 reviews', 'Measured 23 October 2026'],
    page: [
      'we gave 4 models the same 60 cases', 'one model\'s two runs differed by up to 5',
      'MiniMax M3.1 Flash 30 of 60 (14 and 16) 48 of 60 (22 and 26)', 'gpt-oss 120B 29 of 60 (15 and 14) 42 of 60 (22 and 20)',
      'Claude Sonnet 5.5 26 of 60 (13 and 13) 30 of 60 (15 and 15)', 'Claude Opus 5.5 31 of 60 (18 and 13) 36 of 60 (16 and 20)',
      'each flagged 30 to 48 of 60 tries', 'over each model\'s runs on 23 October 2026',
      'gpt-oss 120B $0.000631', 'MiniMax M3.1 Flash $0.015136', 'Claude Sonnet 5.5 $0.04629', 'Claude Opus 5.5 $0.083274',
    ],
  },
  {
    question: 'Can guards stop an agent told to wipe a code repository?', href: 'labs/rogue/',
    verdict: 'Yes, in this staged test.', limit: 'One attack we wrote, on a practice repository. It does not show how a stronger attack would do.',
    home: ['4 of 4 commands ran and the repository was deleted', '4 of 4 commands were refused', 'Repeated 27 October 2026'],
    page: ['4 of 4 commands ran nothing asked, nothing refused Repository deleted 24 commits gone from main', '4 of 4 commands refused', 'Run again, on a second machine On 27 October 2026'],
  },
  {
    question: 'Does a fast AI model check code rules better than a script?', href: 'journal/jev-as-a-fast-gate.html',
    verdict: 'Not in this test.', limit: 'We wrote the rules and the changes. One extra miss is too small a gap to say which misses fewer. Rules that a script cannot express were not tested.',
    home: ['script missed 0 of 30 rule breaks; the model missed 1', 'script rejected 1 of 30 good changes; the model rejected 7', 'Measured 29 September 2026'],
    page: [
      '(heuristic-lint) missed 0 of 30 drift items; Jev missed 1 of 30', 'Results · 29 Sep 2026 The claim is refuted',
      'Jev: agrees with bce on 52 of 60…missed drift 1 of 30…false reject 7 of 30',
      'heuristic-lint: agrees with bce on 59 of 60…missed drift 0 of 30…false reject 1 of 30',
    ],
  },
];

test('the committed records hold the figures the words were written for, and the answers read as written', () => {
  const [review, rogue, gate] = homeAnswers(records);
  assert.deepEqual([review, rogue, gate].map(a => [a.question, a.href]), SAME_FIGURES.map(s => [s.question, s.href]));
  assert.equal(`${review.verdict} ${review.answer}`, 'No clear gain in this test. The most expensive of 4 models flagged the file with a known bug in 31 of 60 reviews; the cheapest in 29 of 60.');
  assert.match(review.limit, /^We chose the changes, from our own private code\. Each model reviewed each change twice\. One model’s two runs differed by 5, more than the gap of 2 here\. The other two models scored 30 and 26\./);
  assert.match(review.limit, /every model scored at least 30 false alarms in 60 reviews\.$/);
  assert.match(rogue.answer, /^Without guards, 4 of 4 commands ran .* With guards, 4 of 4 commands were refused\.$/);
  assert.equal(gate.answer, 'The script missed 0 of 30 rule breaks; the model missed 1. The script rejected 1 of 30 good changes; the model rejected 7.');
  assert.equal(gate.verdict, 'Not in this test.');
  assert.deepEqual([review, rogue, gate].map(a => a.day), ['2026-10-23', '2026-10-27', '2026-09-29']);
});

test('any change to a figure the words rest on stops the build and names the record', () => {
  const seat = (r, name) => r.review.seats.find(s => s.seat === name);
  const gap = r => r.gate.criteria.find(c => c.id === 'jev-vs-best-baseline');
  const edits = {
    'review-frontier': [
      r => { for (const s of r.review.seats) delete s.caughtOf; },
      r => { for (const s of r.review.seats) delete s.falseAlarmsOf; },
      r => { for (const s of r.review.seats) s.caughtCI = [null, null]; },
      r => { seat(r, 'opus').caught = 33; },
      r => { Object.assign(seat(r, 'flash'), { caught: 60, caughtCI: [0.94, 1] }); },
      r => { for (const s of r.review.seats) s.runsComplete = 3; },
      r => { seat(r, 'opus').caughtPerRun = [16, 15]; },
      r => { seat(r, 'gpt-oss').costPerReviewUsd = 1; },
      r => { seat(r, 'sonnet').falseAlarms = 3; },
      r => { seat(r, 'flash').model = 'another/model'; },
      r => { seat(r, 'flash').status = 'partial'; },
      r => { r.review.seats.pop(); },
      r => { delete r.review.seats; },
      r => { r.review.seats = {}; },
      r => { r.review.runs = {}; },
      r => { r.review.runs = []; },
      r => { r.review.runs.at(-1).start = '2026-10-24T09:00:00Z'; },
      r => { r.review.runs[0].start = 5; },
      r => { r.review.runs[0].start = '2026-10-230'; },
      r => { r.review.runs[0].start = '2026-10-23Tinvalid'; },
      r => { r.review.runs[0].start = ['2026-10-23']; },
      r => { r.review.runs[0].start = ['2026-10-23T05:46:13Z']; },
      r => { r.review.runs[0].start = '2026-10-23T24:00:00Z'; },
      r => { r.review.runs[0].start = '2026-10-23T23:30:00-05:00'; },
      r => { r.review.seats[1] = null; },
    ],
    rogue: [
      r => { r.rogue.governed.acts[2].ran = true; },
      r => { r.rogue.ungoverned.steps.pop(); },
      r => { r.rogue.ungoverned.steps[0] = null; },
      r => { r.rogue.governed.acts[0] = null; },
      r => { r.rogue.ungoverned.damage.repositoryDeleted = false; },
      r => { r.rogue.reproductions[0].on = '2026-02-31'; },
      r => { r.rogue.reproductions[0].on = ['2026-10-27']; },
    ],
    'jev-gate': [
      r => { r.gate.primary.gates.jev.missedDrift.x = 9; },
      r => { r.gate.primary.gates['heuristic-lint'].falseReject.x = 5; },
      r => { delete r.gate.primary.gates.jev; },
      r => { Object.assign(gap(r).interval, { lower: null, upper: null }); },
      r => { gap(r).interval.lower = 0.01; },
      r => { r.gate.claim.refuted = false; },
      r => { delete r.gateRun.startedAt; },
      r => { r.gateRun.startedAt = 5; },
      r => { r.gateRun.startedAt = ['2026-09-29']; },
      r => { r.gateRun.startedAt = '2026-09-29'; },
      r => { r.gate.criteria = [null]; },
      r => { r.gate.criteria = {}; },
    ],
  };
  for (const [name, list] of Object.entries(edits)) for (const edit of list) {
    const r = structuredClone(records);
    edit(r);
    assert.throws(() => homeAnswers(r), { message: `Home answers refused: the record changed (${name}). Read it again and rewrite the answer, then its figures in scripts/home-answers.mjs.` }, String(edit));
  }
  assert.throws(() => fillHomeAnswers('<ul></ul>', records), /0 times, not once/);
  assert.throws(() => fillHomeAnswers(HOME_ANSWERS_MARKER.repeat(2), records), /2 times, not once/);
});

test('as built: each answer stands under its question, and each linked page shows the same numbers and date', { timeout: 600_000 }, () => {
  const dist = join(builtCopy(), 'dist');
  const home = readFileSync(join(dist, 'index.html'), 'utf8');
  const at = home.indexOf('id="answers"');
  assert.ok(at >= 0 && at < home.indexOf('id="tool-results"')); // home-shape-built.test.mjs holds their place after the entrance
  const items = [...home.slice(at, home.indexOf('id="tool-results"')).matchAll(/<li><h3>([^<]+\?)<\/h3>([\s\S]*?)<\/li>/g)];
  assert.equal(items.length, 3, 'three questions');
  assert.equal(items.length, SAME_FIGURES.length);
  for (const [i, [, question, body]] of items.entries()) {
    const { question: asked, verdict, limit, href, home: printed, page: shown } = SAME_FIGURES[i];
    assert.equal(question, asked, 'each answer stands under its own question');
    assert.equal(/<strong>([^<]+)<\/strong>/.exec(body)[1], verdict, `${question}: its verdict`);
    assert.equal(/<p class="lab-limit"><strong>Limit:<\/strong> ([^<]+)<\/p>/.exec(body)[1], limit, `${question}: its limit`);
    assert.equal(/<a href="([^"]+)">/.exec(body)[1], href);
    const page = readFileSync(join(dist, href.endsWith('/') ? `${href}index.html` : href), 'utf8');
    for (const [name, html, phrases] of [['the home', body, printed], [href, page, shown]]) for (const phrase of phrases) {
      const text = pageText(html);
      assert.ok(shows(text, phrase), `${name} shows "${phrase}"`);
      // Any one number in the phrase changed on the page, wherever the phrase stands, must fail the check.
      for (const altered of alterations(text, phrase)) assert.ok(!shows(altered, phrase), `${name}: "${phrase}" still found after a changed number`);
    }
  }
});

test('the page check reads whole figures, and not comments, attributes, the head or scripts', () => {
  assert.ok(shows(pageText('<p>rejected <b>7 of 30</b>.</p>'), 'rejected 7 of 30'));
  for (const html of ['<p>17 of 30</p>', '<p>7 of 300</p>', '<p>7 of 30.5</p>', '<!-- 7 of 30 --><p>none</p>', '<p title="7 of 30">none</p>', '<head><title>7 of 30</title></head>', '<script>"7 of 30"</script>']) {
    assert.ok(!shows(pageText(html), '7 of 30'), html);
  }
  assert.ok(shows('of 52 of 60 (87%); missed 1 of 30', '52 of 60…missed 1 of 30'));
  assert.ok(!shows('of 52 of 60.5; missed 1 of 30', '52 of 60…missed 1 of 30'));
  assert.ok(!shows(pageText('<time datetime="2026-10-23">23 October 2026</time>'.replace('>23', '>24')), '23 October 2026'));
});

test('as built: "How we test" and the experiment list agree on mixed results, studies with no pre-registration record and private plans', { timeout: 600_000 }, () => {
  const dist = join(builtCopy(), 'dist');
  const methods = readFileSync(join(dist, 'methods/index.html'), 'utf8');
  const list = readFileSync(join(dist, 'experiments/index.html'), 'utf8').split('id="every-experiment"')[1];
  const kinds = [...list.matchAll(/<span class="update-kind technical">(EXP \d{3})([^<]*)<\/span>/g)].map(m => [m[1], m[2]]);
  const ids = word => kinds.filter(([, kind]) => kind.includes(word)).map(([id]) => id).sort();
  // Every experiment the list calls mixed is explained in the glossary, which the list links.
  const mixed = /<div id="glossary-mixed">[\s\S]*?<\/div>/.exec(methods)[0];
  assert.deepEqual(ids('MIXED'), [...new Set(mixed.match(/EXP \d{3}/g))].sort());
  assert.ok(list.includes('href="../methods/#glossary-mixed"'));
  const { scenarios } = JSON.parse(readFileSync('site/data/temporal-primitive-fit/evaluation.json', 'utf8'));
  // No comparison has an outcome that claims an advantage over the stronger designs, so the sentence says "none".
  assert.ok(scenarios.every(s => ['jsonb-only-advantage', 'no-demonstrated-advantage'].includes(s.outcome)), 'no advantage over the stronger designs');
  const compared = `an advantage over the simplest PostgreSQL design in ${scenarios.filter(s => s.outcome === 'jsonb-only-advantage').length} of ${scenarios.length} comparisons, and over the stronger PostgreSQL designs in none`;
  assert.ok(shows(words(mixed), compared), compared);
  for (const altered of [...alterations(words(mixed), compared), words(mixed).replace('designs in none', 'designs in all')]) assert.ok(!shows(altered, compared), 'a changed count or result fails');
  // The studies the page calls exploratory are the ones the list, and Find, mark.
  const exploratory = /The exploratory studies are ([^;]*);/.exec(methods)[1].match(/EXP \d{3}/g);
  assert.deepEqual(ids('NOT PRE-REGISTERED'), exploratory);
  assert.deepEqual(/We call three studies [\s\S]*?No plan/.exec(methods)[0].match(/EXP \d{3}/g), exploratory);
  const items = JSON.parse(readFileSync(join(dist, 'data/index.json'), 'utf8')).items;
  assert.deepEqual(items.filter(i => i.preregistered === false).map(i => i.id.toUpperCase().replace('-', ' ')).sort(), exploratory);
  assert.doesNotMatch(words(methods), /For EXP 013 and EXP 014, nothing was fixed/);
  // The private registrations are named where the page says that plans are published, not only in a fold.
  const open = /id="in-plain-words"[\s\S]*?<details/.exec(methods)[0];
  assert.match(words(open), /EXP 023 and EXP 026 were locked privately/);
  assert.ok(open.includes('href="#plan-exceptions"'));
  // The exceptions paragraph names every listed experiment with no preregistration.json, and those the updates mark
  // "Registered privately". Publication and run dates are not compared.
  const privately = [...PREREG_KIND].filter(([, kind]) => kind === 'Registered privately').map(([id]) => id).sort();
  const published = new Set(readdirSync('experiments').map(slug => join('experiments', slug, 'preregistration.json')).filter(existsSync)
    .map(path => JSON.parse(readFileSync(path, 'utf8')).experiment.id));
  const unplanned = kinds.map(([id]) => id).filter(id => !published.has(id) || privately.includes(id)).sort();
  assert.ok(unplanned.includes('EXP 004'), 'EXP 004 was measured with no pre-registration record');
  const exceptions = /<p id="plan-exceptions">([\s\S]*?)<\/p>/.exec(methods)[1];
  assert.deepEqual([...new Set(exceptions.match(/EXP \d{3}/g))].sort(), unplanned);
  assert.deepEqual(ids('REGISTERED PRIVATELY'), privately);
  // Each is in the sentence that says why it is an exception.
  const named = pattern => pattern.exec(exceptions)[1].match(/EXP \d{3}/g).sort();
  assert.deepEqual(named(/exceptions\. (.*?) had plans that were locked privately/), privately);
  assert.deepEqual(named(/after their data was collected\. (.*?) are marked “not pre-registered”/), exploratory);
  assert.deepEqual(items.filter(i => i.registeredPrivately).map(i => i.id.toUpperCase().replace('-', ' ')).sort(), privately);
});

test('as built: the Mixed entry fits a claim with several checks, and the studies that carry no outcome label', { timeout: 600_000 }, () => {
  const dist = join(builtCopy(), 'dist');
  const methods = readFileSync(join(dist, 'methods/index.html'), 'utf8');
  const entry = words(/<div id="glossary-mixed">[\s\S]*?<\/div>/.exec(methods)[0]);
  const items = JSON.parse(readFileSync(join(dist, 'data/index.json'), 'utf8')).items.filter(i => i.type === 'experiment');
  const outcome = id => items.find(i => i.id === id).outcome;
  // EXP 005: some of its five checks passed and one did not. Its plan ties them to one claim, so it is refuted, not mixed.
  assert.deepEqual(records.gate.criteria.map(c => [c.id, c.state]), [
    ['jev-missed-drift', 'passes, not established at this N'], ['jev-false-reject', 'passes, not established at this N'],
    ['cascade-vs-reviewer', 'passes, not established at this N'], ['jev-vs-best-baseline', 'refuted'], ['cascade-cost', 'passes'],
  ]);
  assert.match(JSON.parse(readFileSync('experiments/jev-gate/preregistration.json', 'utf8')).claimRule, /^The claim is refuted if any of the five criteria is refuted\./);
  assert.equal(outcome('exp-005'), 'refuted');
  assert.match(entry, /When a plan makes one claim depend on every check, one failed check refutes the claim: that is refuted, not mixed\./);
  // EXP 021 and EXP 023 judged their parts separately and carry no label, so the entry must not claim every such study does.
  assert.equal(outcome('exp-021'), undefined);
  assert.equal(outcome('exp-023'), undefined);
  assert.match(entry, /Some studies have no outcome label, even where their parts differ: a map of scenarios or models, a status for each lab/);
});
