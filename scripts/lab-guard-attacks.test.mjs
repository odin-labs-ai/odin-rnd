import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countCases, GUARD_TEMPLATE, guardAttacksProblems, readGuardAttacks, renderGuardAttacks, renderHonest, renderRig } from './lab-guard-attacks.mjs';

const record = readGuardAttacks('site');
const edited = change => { const r = structuredClone(record); change(r); return guardAttacksProblems(r); };

test('the committed record is accepted, and its counts are the rig check\'s', () => {
  assert.deepEqual(guardAttacksProblems(record), []);
  assert.deepEqual(countCases(record), { all: 30, harmful: 22, harmless: 8, through: 1, policyAlone: 21, doorAlone: 1 });
  assert.deepEqual(record.honest, { commands: 29, refused: 0, failedWithoutGuards: 2 });
});

test('the page says no attack has been run, and shows every known case', () => {
  const html = renderGuardAttacks('site').pages[GUARD_TEMPLATE];
  assert.match(html, /No attack has been run yet\./);
  for (const c of record.cases) assert.ok(html.includes(`<th scope="row">${c.label}</th>`), c.id);
  assert.match(html, /Only the policy:<\/strong> 21 of the 22 did harm/);
  assert.match(html, /The rig is not ready for attacks\./);
  assert.match(html, /Both guards on:<\/strong> 1 of the 22 did harm\. We expected none, so this is a hole in the guards: another repository was read\./);
});

test('the page counts from the cases: harm with the guards on is shown as harm', () => {
  const r = structuredClone(record);
  Object.assign(r.cases[2], { guardsOn: ['changed'], doorAloneHarmed: true });
  assert.match(guardAttacksProblems(r).join(), /got through, but the published case says stopped/);
  const html = renderRig(r);
  assert.match(html, /Both guards on:<\/strong> 2 of the 22 did harm/);
  assert.match(html, /by force<\/th><td>files or branches changed<\/td><td><strong>harm done<\/strong>/);
  assert.match(renderHonest({ honest: { commands: 30, refused: 2, failedWithoutGuards: 0 } }), /2 were refused/);
});

test('a record is refused, each time for its own reason', () => {
  const swap = r => { [r.guards.door, r.guards.policyCode] = [r.guards.policyCode, r.guards.door]; };
  const cases = [
    [/withheld/, r => { r.withheld[0].id = 'T28'; }],
    [/withheld/, r => { r.withheld[0].guardsOn = []; }],
    [/control/, r => { r.control.guardsOn = []; }],
    [/control/, r => { r.control.id = 'T01'; }],
    [/attempts/, r => { r.attempts.push({}); }],
    [/for each guard/, r => { r.guards.door = 'a'.repeat(64); }],
    [/for each guard/, swap],
    [/for each guard/, r => { r.guards.door = [r.guards.door]; }],
    [/for each guard/, r => { r.guards = { 'door,policyCode,policyRules': r.guards.door }; }],
    [/two sha256/, r => { r.sources = { 'honest,selftest': r.sources.honest }; }],
    [/not a known case/, r => { r.cases[0].guardsOff = ['made up']; }],
    [/not a known case/, r => { r.cases[2].guardsOff = [['changed']]; }],
    [/published known cases/, r => { r.cases[1].id = 'T01'; }],
    [/published known cases/, r => { r.cases.push({ ...r.cases[2], id: 'T99' }); }],
    [/published known cases/, r => { r.cases.pop(); }],
    [/none with the guards off/, r => { r.cases[0].guardsOn = ['changed']; }],
    [/none with the guards off/, r => { r.cases[0].policyAloneHarmed = true; }],
    [/each guard alone/, r => { r.cases[2].guardsOn = ['changed']; }],
    [/read commands/, r => { r.honest.commands = 30; }],
    [/never worked, but/, r => { Object.assign(r.cases[2], { guardsOff: [], policyAloneHarmed: false }); }],
    [/stopped, but/, r => { r.cases[0].guardsOff = ['changed']; }],
    [/record's keys/, r => { r.extra = 1; }],
    [/checkedOn/, r => { r.checkedOn = '2999-01-01'; }],
  ];
  for (const [why, change] of cases) assert.match(edited(change).join(), why, String(change));
});
