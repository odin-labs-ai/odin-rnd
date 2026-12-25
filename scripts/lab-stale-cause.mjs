// Why is a daily lab behind? A read-only diagnosis of one staleness report, using public pull request data only.
//
//   node scripts/lab-stale-cause.mjs --report staleness.json --pulls pulls.json [--json]
//
// --report is what `node scripts/factory-staleness.mjs --out DIR` writes. --pulls is GitHub's own public answer:
//   curl 'https://api.github.com/repos/odin-labs-ai/odin-rnd/pulls?state=all&sort=created&direction=desc&per_page=100'
// It reads those two files and prints. This file makes no network call, writes no file and starts nothing.
//
// Pull requests are read back to the report's own time, so an old report can be replayed later. GitHub's list holds only
// the last close, so one that was closed, reopened and closed again is read as open in between.
// A cause is named only when the public data shows it. It says what holds the lab back at that moment, not what began
// the delay: the lab runner is private, so a run that never became a pull request reads "cause not known".
//
// Exit 0: diagnosed (also when a cause is not known). 1: an input could not be read. 2: bad arguments.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUtcIsoTimestamp, LAB_RECORD_AGE_HOURS, normalizeRecordPRs } from './factory-staleness.mjs';
import { STALE_AFTER_HOURS } from './lab-health.mjs';

export const UNKNOWN = 'cause not known';
const HOUR = 3600000;
const LAB = /^[a-z]+(-[a-z]+)*$/;
// records/<lab>-<day>[-<day>...]-<time>, the name the lab runner gives a record branch.
const RECORD_REF = /^records\/([a-z]+(?:-[a-z]+)*)-((?:\d{8}-)+)\d{6}$/;
const instant = (value, what) => {
  if (!isUtcIsoTimestamp(value)) throw new Error(`${what} is not a UTC timestamp`);
  return Date.parse(value);
};

/** The record pull requests that existed at `at`, each with its lab, newest day and state at that moment. */
function recordPulls(raw, at) {
  const counted = new Set(normalizeRecordPRs(raw).map(pr => pr.number)); // refuses a malformed list; drops forks
  return raw.filter(pr => counted.has(pr.number)).flatMap(pr => {
    if (!Number.isSafeInteger(pr.number) || pr.number < 1) throw new Error('pulls: an entry has no number');
    if (pr.merged_at === undefined || pr.closed_at === undefined) throw new Error(`pulls: #${pr.number} does not say whether it was closed or merged`);
    const created = instant(pr.created_at, `pulls: #${pr.number} created_at`);
    const by = value => value !== null && instant(value, `pulls: #${pr.number} closed_at or merged_at`) <= at;
    const merged = by(pr.merged_at), closed = by(pr.closed_at), name = RECORD_REF.exec(pr.head.ref);
    if (created > at) return [];
    return [{ number: pr.number, created, state: merged ? 'merged' : closed ? 'closed' : 'open', lab: name?.[1] ?? null, lastDay: name ? name[2].split('-').filter(Boolean).sort().at(-1) : null }];
  });
}

function causeOf({ lab, latest }, pulls, at) {
  const unknown = why => ({ cause: null, words: `${UNKNOWN}: ${why}` });
  if (!isUtcIsoTimestamp(latest)) return unknown('the report could not read when this lab last ran');
  if (!pulls.some(pr => pr.created <= Date.parse(latest))) return unknown('the pull request list does not reach back to its last run');
  const day = latest.slice(0, 10).replaceAll('-', '');
  // Only a pull request that brings a later day than the published one could have made the lab current.
  const newer = pulls.filter(pr => pr.lab === lab && pr.lastDay > day);
  const find = state => newer.filter(pr => pr.state === state).sort((a, b) => a.created - b.created)[0];
  const waiting = find('open'), merged = find('merged'), closed = find('closed');
  const named = (cause, pr, words) => ({ cause, pull: pr.number, words });
  if (waiting) return named('update-waiting', waiting, `a newer update is waiting to be merged: #${waiting.number}, open for ${((at - waiting.created) / HOUR).toFixed(1)}h`);
  if (merged) return named('copy-behind', merged, `a newer update is merged (#${merged.number}), but the newest run this report counts is older than its days`);
  if (closed) return named('update-closed', closed, `its newer update, #${closed.number}, was closed without being merged, and no other one carries newer runs`);
  return unknown('no update with newer runs was offered in public');
}

/** Pure: a staleness report + GitHub's pull request list -> one line per lab that is behind, oldest first. */
export function diagnose(report, rawPulls) {
  const at = instant(report?.now, 'report: now');
  const labs = report.signals?.find?.(s => s?.id === 'lab-record-age')?.evidence?.labs;
  if (!Array.isArray(labs) || !labs.length) throw new Error('report: it holds no reading of the daily labs');
  const pulls = recordPulls(rawPulls, at);
  return labs.flatMap(entry => {
    if (!LAB.test(entry?.lab ?? '')) throw new Error('report: a lab has no readable name');
    const age = isUtcIsoTimestamp(entry.latest) ? (at - Date.parse(entry.latest)) / HOUR : null;
    if (age !== null && age >= 0 && age <= LAB_RECORD_AGE_HOURS) return [];
    const state = age === null || age < 0 ? 'unreadable' : age > STALE_AFTER_HOURS ? 'stale' : 'late';
    return [{ lab: entry.lab, state, ageHours: age === null ? null : Math.round(age * 10) / 10, ...(age < 0 ? { cause: null, words: `${UNKNOWN}: its last run is dated after the report itself` } : causeOf(entry, pulls, at)) }];
  }).sort((a, b) => (b.ageHours ?? Infinity) - (a.ageHours ?? Infinity));
}

export function render(report, found) {
  const head = `As of ${report.now}. Late: over ${LAB_RECORD_AGE_HOURS}h since its last published run. Stale: over ${STALE_AFTER_HOURS}h.`;
  return [head, ...(found.length ? found.map(f => `- ${f.lab}: ${f.state}${f.ageHours === null ? '' : `, ${f.ageHours}h`}. ${f.words}.`) : ['No daily lab is behind.'])].join('\n');
}

export function main(argv, print = console.log, complain = console.error) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (argv[i] === '--json' && !opt.json) { opt.json = true; continue; }
    const value = argv[i + 1];
    if (!['--report', '--pulls'].includes(argv[i]) || opt[key] || !value || value.startsWith('--')) { complain(`lab-stale-cause: cannot take ${argv[i]} as written`); return 2; }
    opt[key] = value; i++;
  }
  if (!opt.report || !opt.pulls) { complain('lab-stale-cause: needs --report FILE and --pulls FILE'); return 2; }
  try {
    const [report, pulls] = [opt.report, opt.pulls].map(file => JSON.parse(readFileSync(file, 'utf8')));
    const found = diagnose(report, pulls);
    print(opt.json ? JSON.stringify({ now: report.now, labs: found }, null, 2) : render(report, found));
    return 0;
  } catch (error) { complain(`lab-stale-cause: ${error.message}`); return 1; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) process.exitCode = main(process.argv.slice(2));
