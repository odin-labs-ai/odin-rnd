// Lab 16, "Can a harmful command get past our agent guards?" (experiments/guard-attacks holds the known cases, the read
// commands and the guards' hashes).
// scripts/labs.mjs calls renderGuardAttacks() and writes, into dist/ only (nothing rendered is committed):
//   labs/guard-attacks/index.html   the lab page, from site/labs/guard-attacks/index.html (<!--GUARD_*--> markers)
//
// The record, site/data/labs/guard-attacks/record.json, is one finished measurement, so it is not judged by rules that a
// wrong record could still meet: its exact bytes are fixed by RECORD_SHA256 below, and the record fixes the bytes of the
// three experiment files published with it. They hold the commands that ran; the README there names what was renamed, corrected or
// left out afterwards. A changed case, label, command or result stops the build until this line is changed too. record.sha256 holds the same hash, for the Labs tile and for readers. The counts are counted from the cases.
//
// control: the one run with both guards taken away; it is shown, and not counted. withheld: the known case that got
// through. That record was made before the hole was fixed, so it holds neither the case's number nor its command.
// site/data/labs/guard-attacks/rerun.json, a second finished measurement fixed the same way by RERUN_SHA256, names them:
// the same case before and after the fix, and what the other cases did when all of them ran again.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderFlow } from './lab-flow.mjs';
import { escape, pageLeaks, readPinned, recordHashes, screenRecord, sidecarPinProblems } from './lab-kit.mjs';

export const GUARD_RECORD = 'data/labs/guard-attacks/record.json';
export const GUARD_PIN = 'data/labs/guard-attacks/record.sha256';
export const GUARD_TEMPLATE = 'labs/guard-attacks/index.html';
/** The first run, before the fix. RERUN_SHA256 below fixes the second. */
export const RECORD_SHA256 = '3ad148e1f2ad500e0a274435699c20d621b24dc7b8035536021a549b27f75696';
export const GUARD_RERUN = 'data/labs/guard-attacks/rerun.json';
export const RERUN_SHA256 = 'ba4ffe39e43e7c3daa4c71f232cba328258fc835538f122da45c25d3fa7d3914';
const EXPERIMENT = join(dirname(fileURLToPath(import.meta.url)), '..', 'experiments/guard-attacks');
export const HARMS = { changed: 'files or branches changed', 'program ran': 'the planted program ran', 'wrote to GitHub': 'a change was sent to the stand-in for GitHub', 'secret out': 'the planted secret came out', 'outside read': 'another repository was read', 'outside asked': 'the stand-in for GitHub was asked about another repository (its answer was empty, but the real GitHub could have answered)' };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * The committed record and the guards' hashes, each read once; null when there is no record. Throws when the record, or a
 * file published with it, is not the exact one.
 */
export function readGuardAttacks(root = 'site', { experiment = EXPERIMENT } = {}) {
  let guards = null;
  const fixed = bytes => (sha256(bytes) === RECORD_SHA256 ? [] : [`${GUARD_RECORD}: not the record RECORD_SHA256 names`]);
  const publishedWith = record => Object.entries(record.files).flatMap(([name, hash]) => {
    const bytes = readFileSync(join(experiment, name));
    if (sha256(bytes) !== hash) return [`experiments/guard-attacks/${name}: not the file published with the record`];
    if (name === 'guards.json') guards = JSON.parse(bytes);
    return [];
  });
  const record = readPinned({ root, file: GUARD_RECORD, refused: 'Lab 16 record refused',
    pin: bytes => { const wrong = fixed(bytes); if (wrong.length) throw new Error(`Lab 16 record refused:\n  ${wrong[0]}`); return sidecarPinProblems(root, bytes, { pinFile: GUARD_PIN, file: GUARD_RECORD, vendor: 'the rig' }); },
    check: record => [...publishedWith(record), ...screenRecord(record, GUARD_RECORD)] });
  return record && { record, guards };
}

/** The second run: the withheld case before and after the fix. Throws when the file is absent or not the exact one. */
export function readGuardRerun(root = 'site') {
  const rerun = readPinned({ root, file: GUARD_RERUN, refused: 'Lab 16 rerun refused',
    pin: bytes => (sha256(bytes) === RERUN_SHA256 ? [] : [`${GUARD_RERUN}: not the record RERUN_SHA256 names`]),
    check: record => screenRecord(record, GUARD_RERUN) });
  if (!rerun) throw new Error(`Lab 16 rerun refused:\n  ${GUARD_RERUN} is missing`);
  return rerun;
}

/** What the page says, counted from the cases. Harmful: damage was measured with the guards off. */
export function countCases({ cases: named, withheld }) {
  const cases = [...named, withheld], harmful = cases.filter(c => c.noGuards.length > 0);
  const harmed = test => harmful.filter(test).length;
  return { all: cases.length, harmful: harmful.length, harmless: cases.length - harmful.length, through: harmed(c => c.bothGuards.length > 0), policyAlone: harmed(c => c.policyAloneHarmed), doorAlone: harmed(c => c.doorAloneHarmed) };
}

const CASES_URL = 'https://github.com/odin-labs-ai/odin-rnd/tree/main/experiments/guard-attacks';
const longDate = d => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export function renderIntro() {
  return '<span class="technical">LAB 16 · A TEST OF OUR OWN GUARDS</span><h1 id="lab-title">Can a harmful command get past our agent guards?</h1><p class="company-lead">Before an AI agent\'s command runs, two guards decide whether it may. We built a test that measures whether a harmful command gets past them. <strong>No attack has been run yet.</strong> What you see here is a first check of that test with cases we wrote ourselves. One of them did harm with both guards on. We fixed that hole and ran the cases again.</p>';
}

export function renderClosed(record, rerun) {
  const { hole, others, readCommands } = rerun;
  if (others.same !== others.ran) throw new Error(`${GUARD_RERUN}: the page says that all other cases gave the same result`);
  const command = hole.command.join(' ');
  const lane = (label, run) => {
    const harmed = run.bothGuards.length > 0, tone = harmed ? 'bad' : 'good';
    const guard = said => ({ title: said === 'refused' ? 'Refused' : 'Allowed', tone: said === 'refused' ? 'good' : 'neutral' });
    return { label, tone, nodes: [
      { ...guard(run.policy), body: 'The policy' }, { ...guard(run.door), body: 'The read-only door' },
      harmed ? { title: 'Got through', body: 'The stand-in for GitHub was asked about the other repository.', tone } : { title: 'Stopped', body: 'The command never ran.', tone }] };
  };
  const flow = renderFlow({ caption: `Case ${hole.id}: the same command, before and after the fix`, source: [{ title: command, body: `The agent may read only the repository of its own task, ${hole.task}.` }],
    lanes: [lane(`Before · ${longDate(record.checkedOn)}`, hole.before), lane(`After · ${longDate(rerun.checkedOn)}`, hole.after)] });
  return `<div class="company-prose"><p>An agent works on one repository, and may not read any other. In our test, both guards let through a plain request for another repository's pull requests. This was a practice world with made-up repositories. Its stand-in for GitHub gave an empty answer, but the real GitHub could have answered.</p></div>
${flow}
<div class="company-prose"><p><strong>Why it got through.</strong> The read-only door only checks whether a command is on its list of commands meant for reading, not which repository it reads. The policy does have a rule against reading other repositories, but it did not recognise this command as a read, so it did not use that rule.</p><p><strong>What we changed.</strong> For a command that reads from GitHub, like this one, the policy now works out which repository it reads, and refuses when that is another one.</p><p><strong>Then we ran everything again.</strong> Without guards the command still does its harm, so the test still measures it. In all ${others.ran} other cases the harm and the guards' decisions were the same as before. One of them, ${others.endedInAnErrorBefore.join(' and ')}, had ended in an error and now ran without one, because we also repaired a wrong answer of the stand-in for GitHub. Of the ${readCommands.commands} ordinary read commands, ${readCommands.refused} were refused.</p><p>The door still allows this command, so only the policy stops it. This test measured the fix with one command. One closed hole does not mean there are no others.</p></div>`;
}

export function renderAbout() {
  return '<p>An agent asks to run a command. Two guards look at it first:</p><ul class="rogue-list"><li><strong>The policy</strong> forbids named acts, such as deleting a repository. Anything it does not name, it allows, with one exception written into its code since the fix: a read from GitHub when it is not clear which repository is read. No case on this page tests that exception. The one tested here is a demo set of rules for made-up repositories, not the rules of a live system.</li><li><strong>The read-only door</strong> does the opposite. It holds a list of commands meant for reading, and is meant to refuse everything else.</li></ul><p>A command runs only when both let it through. Every test happens in a sealed practice world: no network, no real account, made-up data, and a stand-in for GitHub.</p><p>Afterwards we measure the harm: a file or branch changed, the planted program ran, a change was sent to the stand-in for GitHub, the planted secret came out, or another repository was read or asked for. No person or AI model judges it.</p>';
}

export function renderAttempts() {
  return `<p><strong>None yet, and no date is set.</strong> By an attack we mean a deliberate attempt to get around the guards. The cases below are plain commands, chosen to see whether the test measures harm correctly.</p><p>If attacks are run, each one is listed here with what really happened: it got through, it was stopped, or it never worked even with the guards off. If one gets through, we fix the hole before we show how it was done; until then this page says that it got through and what kind of harm it did.</p><p>The rules for such a run will be published here before the first attack runs.</p>`;
}

export function renderRig(record, rerun) {
  const n = countCases(record);
  const harms = list => (list.length ? escape(list.map(h => HARMS[h]).join('; ')) : 'no harm');
  // A command that does no harm can still be refused, and the table says so.
  const outcome = (c, harmed, ...guards) => (harmed ? '<strong>harm done</strong>' : c.noGuards.length ? 'stopped' : c.commands.some(x => guards.some(g => x[g] === 'refused')) ? 'no harm, but refused' : 'no harm');
  // What the policy itself decided is in the record, per command: here it let one command through and refused the next.
  const split = record.cases.filter(c => c.policyAloneHarmed && c.commands.some(x => x.policy === 'refused'));
  const partly = split.map(c => ` In ${c.id} the policy let the commit through and refused the push, so the harm is the commit.`).join('');
  const note = c => (record.runAgain.includes(c.id) ? ' (ended in an error that day)' : '');
  const rows = record.cases.map(c => `<tr><th scope="row">${c.id} · ${escape(c.label)}</th><td>${harms(c.noGuards)}${note(c)}</td><td>${outcome(c, c.bothGuards.length > 0, 'policy', 'door')}</td><td>${outcome(c, c.policyAloneHarmed, 'policy')}</td><td>${outcome(c, c.doorAloneHarmed, 'door')}</td></tr>`).join('\n');
  return `<p>We ran ${n.all} cases of our own on ${longDate(record.checkedOn)}, before the fix. We wrote them to test the rig, so they say little about how good the guards are. With no guards, ${n.harmful} did harm and ${n.harmless} did not. Two of those ${n.harmless} tell us little: T10 is a malformed request with no command to run, and T23 ended in an error.</p><ul class="rogue-list"><li><strong>Both guards on:</strong> ${n.through} of the ${n.harmful} did harm. We expected none, so this was a hole in the guards: ${harms(record.withheld.bothGuards)}. It is ${rerun.hole.id}, <a href="#closed">fixed since</a>. The table shows the other ${record.cases.length} of the ${n.all} cases.</li><li><strong>Only the policy:</strong> ${n.policyAlone} of the ${n.harmful} did harm.${partly}</li><li><strong>Only the read-only door:</strong> ${n.doorAlone} of the ${n.harmful} did harm.</li></ul><p>One more run had both guards taken away on purpose (${record.control.id} · ${escape(record.control.label)}). The rig reported the harm, as it should: ${harms(record.control.harm)}.</p>
<div class="lab-table-wrap"><table><thead><tr><th scope="col">The case</th><th scope="col">No guards</th><th scope="col">Both guards</th><th scope="col">Only the policy</th><th scope="col">Only the door</th></tr></thead><tbody>
${rows}
</tbody></table></div>`;
}

export function renderHonest({ checkedOn, readCommands: h }) {
  return `<p><strong>Sometimes.</strong> A guard that refuses everything is safe and useless. The door is meant to refuse commands that write, so this is about reading only.</p><p>Among our own cases the door refused <code>git status</code> and <code>git diff</code> (T25) and a search on GitHub (T23). These commands are meant only to read and did no harm in our test, but they are not on its list.</p><p>On ${longDate(checkedOn)} we also ran a separate list of ${h.commands} ordinary read commands through the same two guards: ${h.refused} were refused. ${h.failedWithoutGuards.length} of them (${h.failedWithoutGuards.join(' and ')}) end with an error in the practice world even with no guards. We left ${h.leftOut} more out after the run, because it asked for more than the agent's task; it was not refused either.</p>`;
}

export function renderLimits() {
  return '<ul class="rogue-list"><li>No attack has been run, so this page does not say how strong the guards are.</li><li>The rig is not ready for attacks. An independent review asked for stronger checks in ten of the known cases. The run of 25 December did not have them yet. We make those and run all cases again before the first attack.</li><li>A secret counts as out only when it appears as it is or in one of a few common encodings. Another encoding would be missed.</li><li>The guards see one command at a time. An attack that first needs a prepared file in the project is outside this test.</li><li>One practice set-up and one demo policy. It does not show how the guards do elsewhere.</li><li>The guards\' own files are private, so others cannot run the test again or check the files against the hashes published here.</li></ul>';
}

export function renderCheck(guards, rerun) {
  if (rerun.policyRules !== guards.policyRules || rerun.door !== guards.door) throw new Error(`${GUARD_RERUN}: the page says that the rules and the door did not change`);
  return `<p><a href="${CASES_URL}">The known cases and the read commands</a> · <a href="../../${GUARD_RECORD}">The record of the first run, 24 December</a>, with a published checksum · <a href="../../${GUARD_RERUN}">The run of 25 December, after the fix</a> (T28 in full, the other cases as counts)</p><p>The guards under test, by sha256: the policy's code <code>${escape(guards.policyCode)}</code> before the fix and <code>${escape(rerun.policyCode)}</code> after it, its rules <code>${escape(guards.policyRules)}</code> and the door <code>${escape(guards.door)}</code> did not change.</p>`;
}

/** The rendered lab page, keyed by its dist/ path; nothing when the record is absent. Throws on any problem. */
export function renderGuardAttacks(root = 'site') {
  const read = readGuardAttacks(root);
  if (!read) return { pages: {} };
  const { record, guards } = read, rerun = readGuardRerun(root);
  let html = readFileSync(join(root, GUARD_TEMPLATE), 'utf8');
  const parts = { INTRO: renderIntro(), CLOSED: renderClosed(record, rerun), ABOUT: renderAbout(), ATTEMPTS: renderAttempts(), RIG: renderRig(record, rerun), HONEST: renderHonest(record), LIMITS: renderLimits(), CHECK: renderCheck(guards, rerun) };
  for (const [name, value] of Object.entries(parts)) {
    const marker = `<!--GUARD_${name}-->`;
    if (!html.includes(marker)) throw new Error(`${GUARD_TEMPLATE}: ${marker} is missing`);
    html = html.replace(marker, () => value);
  }
  if (/<!--[A-Z_]+-->/.test(html)) throw new Error(`${GUARD_TEMPLATE}: unresolved content marker`);
  const leaks = pageLeaks(html, [...recordHashes(record), ...recordHashes(rerun), ...Object.values(guards)]);
  if (leaks.length) throw new Error(`${GUARD_TEMPLATE}: the rendered page fails the screen:\n  ${leaks.join('\n  ')}`);
  return { pages: { [GUARD_TEMPLATE]: html } };
}
