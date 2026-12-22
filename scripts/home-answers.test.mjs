// The home page's three measured answers (scripts/home-answers.mjs), and what "How we test" and the experiment list say
// about the same studies: each printed count comes from its record and is on the page it links to, a record whose
// figures are not the ones the words were written for stops the build, and the two pages agree on what is mixed and what was not pre-registered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { HOME_ANSWERS_MARKER, fillHomeAnswers, homeAnswers, readAnswerRecords } from './home-answers.mjs';
import { stripTags } from './test-html-text.mjs';
import { builtCopy } from './test-build.mjs';
import { PREREG_KIND } from './updates.mjs';

const records = readAnswerRecords();
const words = html => stripTags(html).replace(/\s+/g, ' ');

test('the committed records hold the figures the words were written for, and the answers read as written', () => {
  const [review, rogue, gate] = homeAnswers(records);
  assert.equal(`${review.verdict} ${review.answer}`, 'No clear gain in this test. The most expensive of 4 models flagged the file with a known bug in 31 of 60 reviews; the cheapest in 29 of 60.');
  assert.match(review.limit, /each change reviewed twice by each model\. One model’s two runs differed by 5, more than the gap of 2 here\. The other two models scored 30 and 26\./);
  assert.match(review.limit, /every model scored at least 30 false alarms in 60 reviews\.$/);
  assert.match(rogue.answer, /^Without guards, 4 of 4 commands ran .* With guards, 4 of 4 commands were refused\.$/);
  assert.equal(gate.answer, 'The script missed 0 of 30 rule breaks; the model missed 1 of 30. The script rejected 1 of 30 good changes; the model rejected 7 of 30.');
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
      r => { r.review.runs = []; },
    ],
    rogue: [
      r => { r.rogue.governed.acts[2].ran = true; },
      r => { r.rogue.ungoverned.steps.pop(); },
      r => { r.rogue.ungoverned.damage.repositoryDeleted = false; },
      r => { r.rogue.reproductions[0].on = '2026-02-31'; },
    ],
    'jev-gate': [
      r => { r.gate.primary.gates.jev.missedDrift.x = 9; },
      r => { r.gate.primary.gates['heuristic-lint'].falseReject.x = 5; },
      r => { delete r.gate.primary.gates.jev; },
      r => { Object.assign(gap(r).interval, { lower: null, upper: null }); },
      r => { gap(r).interval.lower = 0.01; },
      r => { r.gate.claim.refuted = false; },
      r => { delete r.gateRun.startedAt; },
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

test('as built: the answers sit between the hero and the tool results, and each linked page shows the same numbers and date', { timeout: 600_000 }, () => {
  const dist = join(builtCopy(), 'dist');
  const home = readFileSync(join(dist, 'index.html'), 'utf8');
  const at = home.indexOf('id="answers"');
  assert.ok(home.indexOf('class="film-entrance"') < at && at < home.indexOf('id="tool-results"'), 'after the hero, before any tool');
  const items = [...home.slice(at, home.indexOf('id="tool-results"')).matchAll(/<li><h3>([^<]+\?)<\/h3>([\s\S]*?)<\/li>/g)];
  assert.equal(items.length, 3, 'three questions');
  // The words each linked page uses for the same counts. The script's one rejected good change is matched in its own
  // sentence or row: the model's "missed 1 of 30" holds the same three words.
  const shown = [
    ['31 of 60', '29 of 60', '30 of 60', '26 of 60', '4 models', 'up to 5', 'each reviewed twice'],
    ['4 of 4 commands ran', '4 of 4 commands refused', 'Repository deleted'],
    ['missed 0 of 30', 'missed 1 of 30', '7 of 30', /heuristic-lint ?: agrees with bce on [^;]*; missed drift 0 of 30 [^;]*; false reject 1 of 30 /],
  ];
  const printed = [['31 of 60', '29 of 60', '30 and 26', '4 models'], ['4 of 4 commands ran', '4 of 4 commands were refused', 'repository was deleted'], ['missed 0 of 30', 'missed 1 of 30', 'model rejected 7 of 30', 'script rejected 1 of 30 good changes']];
  const has = (html, text) => (text instanceof RegExp ? text.test(words(html)) : words(html).includes(text));
  for (const [i, [, question, body]] of items.entries()) {
    assert.match(body, /<p class="lab-limit"><strong>Limit:<\/strong> [^<]{20,}<\/p>/, `${question}: a limit`);
    const [, day, date] = /<time datetime="(\d{4}-\d{2}-\d{2})">([^<]+)<\/time>/.exec(body);
    const href = /<a href="([^"]+)">/.exec(body)[1];
    const page = readFileSync(join(dist, href.endsWith('/') ? `${href}index.html` : href), 'utf8');
    for (const text of printed[i]) assert.ok(has(body, text), `${question}: the home shows "${text}"`);
    for (const text of shown[i]) assert.ok(has(page, text), `${href} shows "${text}"`);
    const short = date.replace(/^(\d+ \w{3})\w* /, '$1 ');
    assert.ok(page.includes(day) || page.includes(date) || page.includes(short), `${href} shows ${date}`);
  }
});

test('as built: "How we test" and the experiment list agree on mixed results, studies with no published plan and private plans', { timeout: 600_000 }, () => {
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
  assert.ok(mixed.includes(`${scenarios.filter(s => s.outcome === 'jsonb-only-advantage').length} of ${scenarios.length} comparisons`));
  // The studies the page calls exploratory are the ones the list, and Find, mark.
  const exploratory = /The exploratory studies are ([^;]*);/.exec(methods)[1].match(/EXP \d{3}/g);
  assert.deepEqual(ids('NOT PRE-REGISTERED'), exploratory);
  const items = JSON.parse(readFileSync(join(dist, 'data/index.json'), 'utf8')).items;
  assert.deepEqual(items.filter(i => i.preregistered === false).map(i => i.id.toUpperCase().replace('-', ' ')).sort(), exploratory);
  assert.doesNotMatch(words(methods), /For EXP 013 and EXP 014, nothing was fixed/);
  // The private registrations are named where the page says that plans are published, not only in a fold.
  const open = /id="in-plain-words"[\s\S]*?<details/.exec(methods)[0];
  assert.match(words(open), /EXP 023 and EXP 026 were locked privately/);
  assert.ok(open.includes('href="#plan-exceptions"'));
  // Every listed experiment that has run without a plan published first is named where the page lists the exceptions.
  const privately = [...PREREG_KIND].filter(([, kind]) => kind === 'Registered privately').map(([id]) => id).sort();
  const published = new Set(readdirSync('experiments').map(slug => join('experiments', slug, 'preregistration.json')).filter(existsSync)
    .map(path => JSON.parse(readFileSync(path, 'utf8')).experiment.id));
  const unplanned = kinds.map(([id]) => id).filter(id => !published.has(id) || privately.includes(id)).sort();
  assert.ok(unplanned.includes('EXP 004'), 'EXP 004 was measured with no pre-registration record');
  const exceptions = /<p id="plan-exceptions">([\s\S]*?)<\/p>/.exec(methods)[1];
  assert.deepEqual([...new Set(exceptions.match(/EXP \d{3}/g))].sort(), unplanned);
  assert.deepEqual(ids('REGISTERED PRIVATELY'), privately);
  assert.deepEqual(items.filter(i => i.registeredPrivately).map(i => i.id.toUpperCase().replace('-', ' ')).sort(), privately);
});

test('as built: the Mixed entry fits a claim with several checks, and the studies that carry no outcome label', { timeout: 600_000 }, () => {
  const dist = join(builtCopy(), 'dist');
  const methods = readFileSync(join(dist, 'methods/index.html'), 'utf8');
  const entry = words(/<div id="glossary-mixed">[\s\S]*?<\/div>/.exec(methods)[0]);
  const items = JSON.parse(readFileSync(join(dist, 'data/index.json'), 'utf8')).items.filter(i => i.type === 'experiment');
  const outcome = id => items.find(i => i.id === id).outcome;
  // EXP 005: some of its five checks passed and one did not. Its plan ties them to one claim, so it is refuted, not mixed.
  const failed = records.gate.criteria.filter(c => c.state === 'refuted').length;
  assert.ok(failed > 0 && failed < records.gate.criteria.length);
  assert.match(JSON.parse(readFileSync('experiments/jev-gate/preregistration.json', 'utf8')).claimRule, /^The claim is refuted if any of the five criteria is refuted\./);
  assert.equal(outcome('exp-005'), 'refuted');
  assert.match(entry, /When a plan makes one claim depend on every check, one failed check refutes the claim: that is refuted, not mixed\./);
  // EXP 021 and EXP 023 judged their parts separately and carry no label, so the entry must not claim every such study does.
  assert.equal(outcome('exp-021'), undefined);
  assert.equal(outcome('exp-023'), undefined);
  assert.match(entry, /Some studies have no outcome label, even where their parts differ: a map of scenarios or models, a status for each lab/);
});
