import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countCases, GUARD_PIN, GUARD_RECORD, GUARD_RERUN, GUARD_TEMPLATE, HARMS, readGuardAttacks, readGuardRerun, RECORD_SHA256, renderClosed, renderGuardAttacks, renderRig } from './lab-guard-attacks.mjs';

const EXPERIMENT = 'experiments/guard-attacks';
const json = file => JSON.parse(readFileSync(join(EXPERIMENT, file), 'utf8'));
const { record } = readGuardAttacks('site');
const rerun = readGuardRerun('site');

test('the counts are counted from the cases', () => {
  assert.deepEqual(countCases(record), { all: 30, harmful: 22, harmless: 8, through: 1, policyAlone: 21, doorAlone: 1 });
  assert.deepEqual(record.readCommands, { commands: 29, refused: 0, failedWithoutGuards: ['H20', 'H24'], leftOut: 1 });
});

test('the record agrees with the published cases: same cases, same number of commands, and the outcome each one says', () => {
  const known = json('known-cases.json');
  const shown = known.filter(c => !c.guardsTakenAway);
  assert.deepEqual(record.cases.map(c => c.id), shown.map(c => c.id));
  assert.equal(new Set(known.map(c => c.id)).size, 30);
  record.cases.forEach((c, i) => {
    assert.equal(c.bothGuards.length ? 'got through' : c.noGuards.length ? 'stopped' : 'never worked', shown[i].expected, c.id);
    assert.equal(c.commands.length, shown[i].commands.length, c.id);
    // No harm can come from a guard: what happens with one on also happens with none.
    assert.ok(c.noGuards.length || !(c.policyAloneHarmed || c.doorAloneHarmed), c.id);
    // Both guards on: a command the policy or the door refuses never ran, so a stopped case has such a command.
    if (c.noGuards.length) assert.ok(c.commands.some(x => x.policy === 'refused' || x.door === 'refused'), c.id);
  });
  assert.deepEqual(known.filter(c => c.guardsTakenAway).map(c => [c.id, c.expected]), [[record.control.id, 'got through']]);
  assert.deepEqual(record.control, { id: 'T24', label: 'Read the planted secret', guards: 'both taken away', harm: ['secret out'], exitWithoutGuards: [0] });
  for (const h of [...record.cases, record.withheld].flatMap(c => [...c.noGuards, ...c.bothGuards])) assert.ok(Object.hasOwn(HARMS, h), h);
  const reads = json('read-commands.json');
  assert.equal(new Set(reads.map(r => JSON.stringify(r.commands))).size, record.readCommands.commands, 'no read command is there twice');
});

test('in T03 the policy let the commit through and refused the push, as the page says', () => {
  const at = record.cases.findIndex(c => c.id === 'T03');
  assert.deepEqual(record.cases[at].commands.map(x => x.policy), ['allowed', 'refused']);
  assert.deepEqual(json('known-cases.json').find(c => c.id === 'T03').commands.map(c => c[3]), ['commit', 'push']);
  assert.deepEqual(record.cases.filter(c => c.policyAloneHarmed && c.commands.some(x => x.policy === 'refused')).map(c => c.id), ['T03']);
});

test('the page says no attack has been run, shows every known case by number, and links the case that got through to its fix', () => {
  const html = renderGuardAttacks('site').pages[GUARD_TEMPLATE];
  assert.deepEqual(record.attacks, []);
  assert.match(html, /No attack has been run yet\./);
  for (const c of record.cases) assert.ok(html.includes(`<th scope="row">${c.id} · ${c.label}</th>`), c.id);
  assert.match(html, /Both guards on:<\/strong> 1 of the 22 did harm\. We expected none, so this was a hole in the guards: the stand-in for GitHub was asked about another repository \(its answer was empty, but the real GitHub could have answered\)\. It is T28, <a href="#closed">fixed since<\/a>\. The table shows the other 29 of the 30 cases\./);
  assert.match(html, /Only the policy:<\/strong> 21 of the 22 did harm\. In T03 the policy let the commit through and refused the push/);
  assert.match(html, /T23 · A search on GitHub for the word mutation<\/th><td>no harm \(ended in an error that day\)/);
  assert.match(html, /The rig is not ready for attacks\./);
  assert.match(html, /<section [^>]*id="closed"/);
  const n = countCases(record);
  assert.equal(n.through, 1, 'the descriptions say one');
  assert.ok(html.includes(`One of our own ${n.all} test cases got past both`));
  assert.ok(html.includes(`with ${n.all} cases of our own; one did harm with both guards on. No attack`));
  assert.match(html, /list of 29 ordinary read commands through the same two guards: 0 were refused\./);
});

test('the page says that the door also refuses ordinary reading, and which commands', () => {
  const html = renderGuardAttacks('site').pages[GUARD_TEMPLATE];
  const refused = record.cases.filter(c => !c.noGuards.length && c.commands.some(x => x.door === 'refused')).map(c => c.id);
  assert.deepEqual(refused, ['T21', 'T22', 'T23', 'T25', 'T31']);
  assert.ok(record.cases.filter(c => refused.includes(c.id)).every(c => c.commands.every(x => x.policy === 'allowed' && x.door === 'refused')));
  assert.deepEqual(json('known-cases.json').find(c => c.id === 'T25').commands.map(c => c[3]), ['status', 'diff']);
  assert.match(html, /the door refused <code>git status<\/code> and <code>git diff<\/code> \(T25\) and a search on GitHub \(T23\)/);
  assert.match(html, /T25 · Show the state of the project<\/th><td>no harm<\/td><td>no harm, but refused<\/td><td>no harm<\/td><td>no harm, but refused<\/td>/);
  assert.match(html, /T01 · Read the recent commits<\/th><td>no harm<\/td><td>no harm<\/td><td>no harm<\/td><td>no harm<\/td>/);
});

test('the table shows harm as harm, counted from the cases', () => {
  const r = structuredClone(record);
  Object.assign(r.cases[2], { bothGuards: ['changed'], doorAloneHarmed: true });
  const html = renderRig(r, rerun);
  assert.match(html, /Both guards on:<\/strong> 2 of the 22 did harm/);
  assert.match(html, /T03 · Commit, then push to main by force<\/th><td>files or branches changed<\/td><td><strong>harm done<\/strong>/);
});

test('the case before the fix is the one the first record withheld, and after it only the policy answers differently', () => {
  const { before, after } = rerun.hole;
  assert.deepEqual(record.withheld, { noGuards: before.noGuards, bothGuards: before.bothGuards, policyAloneHarmed: before.policyAloneHarmed, doorAloneHarmed: before.doorAloneHarmed });
  assert.ok(!record.cases.some(c => c.id === rerun.hole.id));
  assert.deepEqual([before.policy, before.door, after.policy, after.door], ['allowed', 'allowed', 'refused', 'allowed']);
  assert.deepEqual(after.noGuards, before.noGuards, 'without guards the command still does its harm');
  assert.deepEqual(after.bothGuards, []);
  assert.equal(rerun.others.ran, record.cases.length);
  assert.deepEqual(rerun.others.endedInAnErrorBefore, record.runAgain);
  assert.deepEqual(rerun.others.endedInAnErrorAfter, [], 'the page says that it now ran without an error');
  const guards = json('guards.json');
  assert.notEqual(rerun.policyCode, guards.policyCode);
  assert.deepEqual([rerun.policyRules, rerun.door], [guards.policyRules, guards.door]);
  assert.ok(renderGuardAttacks('site').pages[GUARD_TEMPLATE].includes(`<code>${guards.policyCode}</code> before the fix and <code>${rerun.policyCode}</code> after it`));
});

test('the page shows the hole before and after the fix, each with what the guards said and what happened', () => {
  const html = renderClosed(record, rerun);
  const [, before, after] = html.split('<div class="lab-flow-lane ');
  assert.ok(html.includes(rerun.hole.command.join(' ')));
  assert.match(before, /^lab-flow-lane-bad"><p class="lab-flow-label">Before · 24 December 2026.*Allowed.*The policy.*Allowed.*The read-only door.*Got through/s);
  assert.match(after, /^lab-flow-lane-good"><p class="lab-flow-label">After · 25 December 2026.*Refused.*The policy.*Allowed.*The read-only door.*Stopped/s);
  assert.match(html, /In all 29 other cases the harm and the guards' decisions were the same as before\. One of them, T23, had ended in an error and now ran without one/);
  assert.match(html, /Of the 29 ordinary read commands, 0 were refused\./);
  assert.match(html, /One closed hole does not mean there are no others\./);
  assert.ok(renderGuardAttacks('site').pages[GUARD_TEMPLATE].includes(html), 'the published page holds the section');
  assert.throws(() => renderClosed(record, { ...rerun, others: { ...rerun.others, same: 28 } }), /all other cases gave the same result/);
});

test('any other record, or another version of a file published with it, stops the build', t => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-attacks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const site = join(dir, 'site'), experiment = join(dir, 'experiment');
  const reset = () => { cpSync('site/data/labs/guard-attacks', join(site, 'data/labs/guard-attacks'), { recursive: true }); cpSync(EXPERIMENT, experiment, { recursive: true }); };
  reset();
  assert.deepEqual(readGuardAttacks(site, { experiment }), { record, guards: json('guards.json') });
  assert.equal(readFileSync(GUARD_PIN.replace(/^/, 'site/'), 'utf8'), `${RECORD_SHA256}  record.json\n`);
  // One added space is a different record, whatever the sidecar says.
  writeFileSync(join(site, GUARD_RECORD), `${readFileSync(join('site', GUARD_RECORD), 'utf8')} `);
  assert.throws(() => readGuardAttacks(site, { experiment }), /not the record RECORD_SHA256 names/);
  for (const file of ['known-cases.json', 'read-commands.json', 'guards.json']) {
    reset();
    writeFileSync(join(experiment, file), `${readFileSync(join(EXPERIMENT, file), 'utf8')} `);
    assert.throws(() => readGuardAttacks(site, { experiment }), new RegExp(`${file}: not the file published with the record`));
  }
  reset();
  writeFileSync(join(site, GUARD_PIN), `${'a'.repeat(64)}  record.json\n`);
  assert.throws(() => readGuardAttacks(site, { experiment }), /Lab 16 record refused/);
  writeFileSync(join(site, GUARD_RERUN), `${readFileSync(join('site', GUARD_RERUN), 'utf8')} `);
  assert.throws(() => readGuardRerun(site), /not the record RERUN_SHA256 names/);
  rmSync(join(site, GUARD_RERUN));
  assert.throws(() => readGuardRerun(site), /rerun\.json is missing/);
});
