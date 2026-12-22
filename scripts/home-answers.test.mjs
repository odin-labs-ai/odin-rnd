// The home page's three measured answers (scripts/home-answers.mjs), and what "How we test" and the experiment list say
// about the same studies: each printed count comes from its record and is on the page it links to, a record that stops
// supporting the words stops the build, and the two pages agree on what is mixed and what was not pre-registered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { HOME_ANSWERS_MARKER, fillHomeAnswers, homeAnswerProblems, homeAnswers, readAnswerRecords } from './home-answers.mjs';
import { stripTags } from './test-html-text.mjs';
import { builtCopy } from './test-build.mjs';
import { PREREG_KIND } from './updates.mjs';

const records = readAnswerRecords();
const words = html => stripTags(html).replace(/\s+/g, ' ');

test('the committed records support the three answers, and changed counts and dates change the words', () => {
  assert.deepEqual(homeAnswerProblems(records), []);
  const changed = structuredClone(records);
  const dear = changed.review.seats.reduce((a, b) => (a.costPerReviewUsd > b.costPerReviewUsd ? a : b));
  dear.caught = 33;
  changed.gate.primary.gates.jev.missedDrift.x = 9;
  changed.rogue.reproductions[0].on = '2026-11-02';
  const [review, rogue, gate] = homeAnswers(changed);
  assert.match(review.answer, /in 33 of 60 reviews/);
  assert.match(gate.answer, /the model missed 9 of 30\./);
  assert.match(gate.limit, /The gap in misses is 9 changes, within the noise\./);
  assert.match(homeAnswers(records)[2].limit, /The gap in misses is one change, within the noise\./);
  assert.equal(rogue.date, '2026-11-02');
});

test('a record that no longer supports the words stops the build, with the reason', () => {
  const edits = [
    [r => { for (const s of r.review.seats) s.caughtCI = [s.costPerReviewUsd, s.costPerReviewUsd]; }, /uncertainty ranges no longer overlap/],
    [r => { r.review.seats[0].status = 'partial'; }, /did not all finish/],
    [r => { delete r.review.seats[0].caught; }, /a reviewer has no catches/],
    [r => { r.review.runs = []; }, /review-frontier: no run date/],
    [r => { r.rogue.governed.acts[2].ran = true; }, /a guard let a command through/],
    [r => { r.rogue.ungoverned.damage.repositoryDeleted = false; }, /the repository stayed/],
    [r => { r.rogue.reproductions = []; }, /no date for the repeat/],
    [r => { r.gate.claim.refuted = false; }, /no longer behind the script/],
    [r => { r.gate.criteria.find(c => c.id === 'jev-vs-best-baseline').interval.lower = 0.01; }, /no longer includes 0/],
    [r => { delete r.gate.primary.gates.jev; }, /has no counts/],
    [r => { delete r.gateRun.startedAt; }, /jev-gate: no run date/],
  ];
  for (const [edit, reason] of edits) {
    const r = structuredClone(records);
    edit(r);
    assert.throws(() => homeAnswers(r), reason, String(reason));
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
  // The words each linked page uses for the same counts.
  const shown = [
    ['31 of 60', '29 of 60', '30 of 60', '4 models'],
    ['4 of 4 commands ran', '4 of 4 commands refused', 'Repository deleted'],
    ['missed 0 of 30', 'missed 1 of 30', '7 of 30', '1 of 30'],
  ];
  const printed = [['31 of 60', '29 of 60', '30 of 60', '4 models'], ['4 of 4 commands ran', '4 of 4 commands were refused', 'repository was deleted'], ['missed 0 of 30', 'missed 1 of 30', '7 of 30', '1 of 30']];
  for (const [i, [, question, body]] of items.entries()) {
    assert.match(body, /<p class="lab-limit"><strong>Limit:<\/strong> [^<]{20,}<\/p>/, `${question}: a limit`);
    const [, day, date] = /<time datetime="(\d{4}-\d{2}-\d{2})">([^<]+)<\/time>/.exec(body);
    const href = /<a href="([^"]+)">/.exec(body)[1];
    const page = readFileSync(join(dist, href.endsWith('/') ? `${href}index.html` : href), 'utf8');
    for (const text of printed[i]) assert.ok(words(body).includes(text), `${question}: the home shows "${text}"`);
    for (const text of shown[i]) assert.ok(words(page).includes(text), `${href} shows "${text}"`);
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
