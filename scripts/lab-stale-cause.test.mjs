import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diagnose, main, render, UNKNOWN } from './lab-stale-cause.mjs';

// The real alarm of 25 December 2026 (its published report) and GitHub's public answer about the record pull requests,
// fetched later that day and cut to those pull requests and the fields read here. #430 is already merged in it: the script rewinds it.
const DIR = 'scripts/fixtures/2026-12-25-lab-06-waiting';
const read = name => JSON.parse(readFileSync(`${DIR}/${name}`, 'utf8'));
const report = read('staleness.json'), pulls = read('pulls.json');
const of = (list, lab) => list.find(f => f.lab === lab);
const change = (number, fields) => pulls.map(pr => (pr.number === number ? { ...pr, ...fields } : pr));

test('the real alarm: Lab 06 has an update waiting, Lab 13 has no known cause, the current labs are left out', () => {
  const found = diagnose(report, pulls);
  assert.deepEqual(found.map(f => [f.lab, f.state, f.ageHours, f.cause]), [['measured-blind', 'stale', 127.3, null], ['review', 'stale', 79.3, 'update-waiting']]);
  assert.equal(of(found, 'review').pull, 430);
  assert.match(of(found, 'review').words, /waiting to be merged: #430, open for 30\.2h/);
  assert.ok(of(found, 'measured-blind').words.startsWith(UNKNOWN));
  assert.match(render(report, found), /- review: stale, 79\.3h\. a newer update is waiting/);
});

test('an update closed without a merge, and one merged but not in the copy read, are named as such', () => {
  const at = '2026-12-25T10:00:00Z';
  assert.equal(of(diagnose(report, change(430, { merged_at: null, closed_at: at })), 'review').cause, 'update-closed');
  assert.equal(of(diagnose(report, change(430, { merged_at: at, closed_at: at })), 'review').cause, 'copy-behind');
  const both = change(430, { merged_at: null, closed_at: at });
  both.push({ ...both.find(pr => pr.number === 430), number: 431 });
  assert.match(of(diagnose(report, both), 'review').words, /no newer one is open or merged/, 'two closed updates');
});

test('it says "cause not known" rather than guess', () => {
  const review = list => of(diagnose(report, list), 'review');
  const without = pulls.filter(pr => pr.number !== 430);
  assert.equal(review(without).cause, null, 'no update offered');
  assert.equal(review([]).cause, null, 'an empty list proves nothing');
  assert.match(review(pulls.filter(pr => pr.created_at > '2026-12-24')).words, /does not reach back/);
  const head = ref => ({ head: { ...pulls[0].head, ref } });
  assert.equal(review(change(430, head('records/review-20261222-070446'))).cause, null, 'an update with no newer day');
  assert.equal(review(change(430, head('records/rogue-20261224-070446'))).cause, null, "another lab's update");
  assert.equal(review(change(430, { head: { ref: 'records/review-20261224-070446', repo: { full_name: 'someone/odin-rnd' } } })).cause, null, "a fork's branch");
  assert.equal(review(change(430, { created_at: '2026-12-25T13:30:00Z' })).cause, null, 'an update opened after the report');
});

test('late (over 24h) and stale (over 48h) are told apart, and an unreadable lab is not dropped', () => {
  const withLatest = latest => ({ now: report.now, signals: [{ id: 'lab-record-age', evidence: { labs: [{ lab: 'review', latest }] } }] });
  const state = latest => diagnose(withLatest(latest), pulls).map(f => f.state);
  assert.deepEqual(state('2026-12-24T13:19:09Z'), []);
  assert.deepEqual(state('2026-12-24T13:19:08Z'), ['late']);
  assert.deepEqual(state('2026-12-23T13:19:09Z'), ['late']);
  assert.deepEqual(state('2026-12-23T13:19:08Z'), ['stale']);
  assert.deepEqual(state(null), ['unreadable']);
  assert.deepEqual(state('2026-12-25T13:19:09Z'), ['unreadable'], 'a run dated after the report');
  const swapped = structuredClone(report); swapped.signals.find(s => s.id === 'lab-record-age').evidence.labs.reverse();
  assert.deepEqual(diagnose(swapped, pulls).map(f => f.lab), ['measured-blind', 'review'], 'oldest first, whatever the report order');
  assert.match(render(report, []), /No daily lab is behind/);
});

test('a report or a list it cannot read is refused, never read as healthy', () => {
  assert.throws(() => diagnose({ now: report.now, signals: [] }, pulls), /no reading of the daily labs/);
  assert.throws(() => diagnose({ ...report, now: 'today' }, pulls), /not a UTC timestamp/);
  assert.throws(() => diagnose(report, { message: 'rate limited' }), /not an array/);
  assert.throws(() => diagnose(report, change(430, { merged_at: undefined })), /does not say whether/);
});

test('the command prints and exits 0, 1 or 2; this file itself has no write, network or start call', () => {
  const run = (...argv) => { const out = []; return [main(argv, t => out.push(t), t => out.push(t)), out.join('\n')]; };
  const files = ['--report', `${DIR}/staleness.json`, '--pulls', `${DIR}/pulls.json`];
  assert.equal(run(...files)[0], 0);
  assert.equal(JSON.parse(run(...files, '--json')[1]).labs.length, 2);
  assert.equal(run('--report', `${DIR}/none.json`, '--pulls', `${DIR}/pulls.json`)[0], 1);
  for (const bad of [[], ['--report'], ['--merge'], [...files, '--pulls', 'x']]) assert.equal(run(...bad)[0], 2);
  const source = readFileSync('scripts/lab-stale-cause.mjs', 'utf8');
  assert.match(source, /import \{ readFileSync \} from 'node:fs'/);
  assert.doesNotMatch(source, /\bfetch\(|child_process|node:https?|writeFile|import\(/);
});
