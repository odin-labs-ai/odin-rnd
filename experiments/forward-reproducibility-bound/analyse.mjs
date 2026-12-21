// EXP 028 analysis. Two independent things live in one script because the pre-registration ties them together: the
// forward coverage/verdict bound over the four labs' own published runs[], and a daily tamper control that proves,
// on THIS record's own committed bytes, that the committed-hash-equals-now-hash rule the labs' records use can still
// say DIFFERENT. Neither needs a model call, a capture file or a network read: both read already-public, already-
// committed bytes in this same checkout.
//
//   node experiments/forward-reproducibility-bound/analyse.mjs                  recompute, write results.json
//   node experiments/forward-reproducibility-bound/analyse.mjs --check          recompute and exit 1 unless it
//                                                                               matches results.json (when one exists)
//   node experiments/forward-reproducibility-bound/analyse.mjs --tamper-check   the daily control alone, no lab reads
//   node experiments/forward-reproducibility-bound/analyse.mjs --window-snapshot  today's coverage, never fails on a
//                                                                               gap; fails on a real BROKEN lab or on a
//                                                                               lab record it cannot read
//
// Amendment 02 (amendment-02/amendment.json) rebinds this script: a lab record that cannot be read whole is a failure,
// never zero runs, and a run's ranAt must be written in UTC ('Z'), so the frozen day rule (its first 10 characters)
// and the window's 30 UTC days name the same day.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DAY_MS = 86400000;
export const AMENDMENT_FILE = join('amendment-02', 'amendment.json');
export const AMENDMENT_PIN = join('amendment-02', 'amendment.sha256');
export const LABS = ['rogue', 'review', 'red-build', 'measured-blind'];

export const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

/** A copy of `buf` with exactly one byte changed: the first ASCII letter's case flipped (charCode XOR 0x20), the
 * same technique scripts/lab-rogue-tamper.mjs's own 'byte-flip' case documents. Throws if `buf` holds no ASCII
 * letter -- this script never silently tampers zero bytes. */
export function flipOneByte(buf) {
  const out = Buffer.from(buf);
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) { out[i] = c ^ 0x20; return out; }
  }
  throw new Error('flipOneByte: no ASCII letter to flip');
}

/** The same rule the labs' own records use: SAME when the two hashes are equal, DIFFERENT otherwise. */
export const verdictOf = (committed, now) => (committed === now ? 'SAME' : 'DIFFERENT');

/** The daily tamper control: on the SAME frozen bytes, the unflipped copy must verdict SAME against the pin, and
 * an in-memory one-byte-flipped copy must verdict DIFFERENT. Nothing here is ever written to disk. */
export function tamperCheck(preregBytes, pinnedHash) {
  const sameVerdict = verdictOf(pinnedHash, sha256Hex(preregBytes));
  const tamperedVerdict = verdictOf(pinnedHash, sha256Hex(flipOneByte(preregBytes)));
  return { sameVerdict, tamperedVerdict, pass: sameVerdict === 'SAME' && tamperedVerdict === 'DIFFERENT' };
}

/** Every way the committed pins no longer match what is actually on disk (empty when all hold). Same discipline
 * as EXP 023's checkPins: a real re-hash of the live bytes, never an echo of a sidecar's own claim. With an amendment,
 * the amendment's own bytes must match its pin, it must amend these pre-registration bytes, and its
 * analysis.rebind must lead from the frozen analysis.sha256 to the live script; the frozen pin alone no longer
 * suffices then, and neither does a rebind from any other hash. */
export function checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash, amendmentText = null, pinnedAmendmentHash = null }) {
  const problems = [];
  const actualPrereg = sha256Hex(preregText);
  if (actualPrereg !== pinnedPreregHash) problems.push(`preregistration.json (sha256 ${actualPrereg}) no longer matches its own pin, preregistration.sha256 (${pinnedPreregHash})`);
  let expectedAnalyse = pinnedAnalyseHash, where = 'preregistration.json#/analysis/sha256';
  if (amendmentText !== null) {
    const actualAmendment = sha256Hex(amendmentText);
    if (actualAmendment !== pinnedAmendmentHash) problems.push(`${AMENDMENT_FILE} (sha256 ${actualAmendment}) no longer matches its own pin, ${AMENDMENT_PIN} (${pinnedAmendmentHash})`);
    let amendment = null;
    try { amendment = JSON.parse(amendmentText); } catch { problems.push(`${AMENDMENT_FILE} is not valid JSON`); }
    const rebind = amendment?.analysis?.rebind;
    if (amendment && amendment.amends?.preregistrationSha256 !== actualPrereg) problems.push(`${AMENDMENT_FILE} amends preregistration sha256 ${amendment.amends?.preregistrationSha256}, not the live ${actualPrereg}`);
    if (amendment && rebind?.from !== pinnedAnalyseHash) problems.push(`${AMENDMENT_FILE} rebinds the analysis from ${rebind?.from}, not from preregistration.json#/analysis/sha256 (${pinnedAnalyseHash})`);
    expectedAnalyse = rebind?.to;
    where = `${AMENDMENT_FILE}#/analysis/rebind/to`;
  }
  const actualAnalyse = sha256Hex(analyseBytes);
  if (actualAnalyse !== expectedAnalyse) problems.push(`analyse.mjs (sha256 ${actualAnalyse}) no longer matches ${where} (${expectedAnalyse})`);
  return problems;
}

/** The live pins of this record's own directory: checkPins over the bytes on disk, with amendment 02 (which must exist). */
export function pinProblems(dir = HERE, analysePath = fileURLToPath(import.meta.url)) {
  const preregText = readFileSync(join(dir, 'preregistration.json'), 'utf8');
  const first = text => text.trim().split(/\s+/)[0];
  let pinnedAnalyseHash;
  try { pinnedAnalyseHash = JSON.parse(preregText).analysis?.sha256; } catch { return ['preregistration.json is not valid JSON']; }
  if (!existsSync(join(dir, AMENDMENT_FILE)) || !existsSync(join(dir, AMENDMENT_PIN))) return [`${AMENDMENT_FILE} or its pin ${AMENDMENT_PIN} is missing: this script is bound by that amendment`];
  return checkPins({
    preregText, pinnedPreregHash: first(readFileSync(join(dir, 'preregistration.sha256'), 'utf8')),
    analyseBytes: readFileSync(analysePath), pinnedAnalyseHash,
    amendmentText: readFileSync(join(dir, AMENDMENT_FILE), 'utf8'), pinnedAmendmentHash: first(readFileSync(join(dir, AMENDMENT_PIN), 'utf8')),
  });
}

/** A run time in the one form this record reads: UTC, 'YYYY-MM-DDTHH:MM:SS', an optional fraction, then 'Z'. For
 * such a time the frozen rule's day (its first 10 characters) IS its UTC day, so the rule and the window's UTC days
 * can never disagree. */
const UTC_STAMP = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

/** -> the UTC day ('YYYY-MM-DD') a run counts toward, by the frozen rule. Throws on any ranAt not written in UTC
 * ('Z'), or naming no real calendar time: such a run is never dropped and never moved to another day. */
export function runDay(ranAt) {
  const m = typeof ranAt === 'string' ? UTC_STAMP.exec(ranAt) : null;
  const t = m ? Date.parse(ranAt) : NaN;
  if (!m || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== m[1]) {
    throw new Error(`ranAt ${JSON.stringify(ranAt)} is not a UTC time of the form YYYY-MM-DDTHH:MM:SS[.fff]Z`);
  }
  return m[1];
}

/** Every in-window UTC day (window.to excluded), 'YYYY-MM-DD', ascending. */
export function windowDays(fromMs, toMs) {
  const out = [];
  for (let t = fromMs; t < toMs; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** -> { runs, problems } for one lab's published record. Never throws. A record read whole, as a JSON object whose
 * runs[] holds only objects with a UTC ranAt, gives its runs (possibly none: a lab with no runs is zero coverage,
 * a gap). Anything else -- a missing or unreadable file, invalid JSON, a value that is not an object (JSON null
 * included), runs[] missing or not an array, or a run that is not an object or has no UTC ranAt -- is a failed
 * read: it gives no runs and names the problem, and every mode that reads lab records then fails. A failed read is
 * never zero runs: a truncated record that held a DIFFERENT run must not read as a quiet gap. */
export function readLabRuns(lab, root = ROOT) {
  const file = `site/data/labs/${lab}/record.json`;
  const fail = why => ({ runs: [], problems: [`${file}: ${why}`] });
  const path = join(root, 'site', 'data', 'labs', lab, 'record.json');
  if (!existsSync(path)) return fail('missing');
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (err) { return fail(`unreadable (${err.code ?? err.message})`); }
  let record;
  try { record = JSON.parse(text); } catch { return fail('not valid JSON'); }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return fail('not a JSON object');
  if (!Array.isArray(record.runs)) return fail('runs is missing or not an array');
  const problems = [];
  record.runs.forEach((r, i) => {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) { problems.push(`${file}: runs[${i}] is not an object`); return; }
    try { runDay(r.ranAt); } catch (err) { problems.push(`${file}: runs[${i}]: ${err.message}`); }
  });
  return problems.length ? { runs: [], problems } : { runs: record.runs, problems: [] };
}

/** One lab's forward-bound result over [fromMs, toMs). Precedence: BROKEN, then GAPPED, then SOUND -- the first
 * that holds is reported; the others are never consulted once one matches. A run is in the window exactly when its
 * day (runDay: the frozen rule's first 10 characters, which for a UTC ranAt is its UTC day) is one of the window's
 * days. One convention, no second instant-based filter. Throws on a run without a UTC ranAt (runDay). */
export function analyseLab(runs, { fromMs, toMs, minCoverage }) {
  const days = windowDays(fromMs, toMs);
  const byDay = new Map(days.map(d => [d, []]));
  for (const r of runs) {
    const day = runDay(r?.ranAt);
    if (byDay.has(day)) byDay.get(day).push(r);
  }
  const missingDays = days.filter(d => byDay.get(d).length === 0);
  const brokenRuns = [...byDay.values()].flat().filter(r => r?.result?.verdict !== 'SAME' || r?.result?.breaches !== 0);
  const coveredDays = days.length - missingDays.length;
  const coverage = days.length ? Math.round((coveredDays / days.length) * 1000) / 1000 : 0;
  const forwardVerdict = brokenRuns.length ? 'BROKEN' : 'HOLDS';
  const verdict = brokenRuns.length ? 'BROKEN' : coverage < minCoverage ? 'GAPPED' : 'SOUND';
  return {
    daysInWindow: days.length,
    coveredDays,
    coverage,
    forwardVerdict,
    missingDays,
    brokenRuns: brokenRuns.map(r => ({ ranAt: r.ranAt, machineClass: r.machineClass, verdict: r.result?.verdict, breaches: r.result?.breaches })),
    verdict,
  };
}

/** The full record: every lab's analyseLab, plus the tamper control, at the moment this runs. */
export function analyse(labRunsByLab, prereg, tamper) {
  const fromMs = Date.parse(prereg.window.from), toMs = Date.parse(prereg.window.to);
  const perLab = {};
  for (const lab of prereg.labs) perLab[lab] = analyseLab(labRunsByLab[lab] ?? [], { fromMs, toMs, minCoverage: prereg.decision.rule.minCoverage });
  return { experiment: prereg.experiment.id, window: { from: prereg.window.from, to: prereg.window.to }, perLab, tamperControl: tamper };
}

function main(argv) {
  const preregText = readFileSync(join(HERE, 'preregistration.json'), 'utf8');
  const prereg = JSON.parse(preregText);
  const pinnedPreregHash = readFileSync(join(HERE, 'preregistration.sha256'), 'utf8').trim().split(/\s+/)[0];
  const pins = pinProblems();
  if (pins.length) { console.error(`EXP 028: ${pins.join('; ')}`); return 1; }

  const tamper = tamperCheck(Buffer.from(preregText), pinnedPreregHash);
  if (!tamper.pass) console.error(`EXP 028: tamper control failed -- unflipped verdict ${tamper.sameVerdict}, flipped verdict ${tamper.tamperedVerdict} (both must read SAME then DIFFERENT)`);

  if (argv.includes('--tamper-check')) {
    console.log(`EXP 028 tamper control: unflipped ${tamper.sameVerdict}, flipped ${tamper.tamperedVerdict} -- ${tamper.pass ? 'PASS' : 'FAIL'}`);
    return tamper.pass ? 0 : 1;
  }

  const labRunsByLab = {};
  const readProblems = [];
  for (const lab of LABS) {
    const { runs, problems } = readLabRuns(lab);
    labRunsByLab[lab] = runs;
    readProblems.push(...problems);
  }
  if (readProblems.length) { console.error(`EXP 028: a lab record could not be read, so no coverage or verdict is reported:\n  ${readProblems.join('\n  ')}`); return 1; }
  const result = analyse(labRunsByLab, prereg, tamper);

  if (argv.includes('--window-snapshot')) {
    for (const [lab, r] of Object.entries(result.perLab)) console.log(`EXP 028 ${lab}: coverage ${r.coveredDays}/${r.daysInWindow} (${r.coverage}), verdict ${r.verdict}${r.missingDays.length ? `, missing ${r.missingDays.length} day(s)` : ''}`);
    console.log(`EXP 028 tamper control: ${tamper.pass ? 'PASS' : 'FAIL'}`);
    const broken = Object.values(result.perLab).some(r => r.verdict === 'BROKEN');
    if (!tamper.pass || broken) return 1;
    return 0;
  }

  const text = `${JSON.stringify(result, null, 1)}\n`;
  const out = join(HERE, 'results.json');
  if (argv.includes('--check')) {
    if (!tamper.pass) return 1;
    if (existsSync(out) && readFileSync(out, 'utf8') !== text) { console.error('EXP 028: results.json is not what the frozen analysis computes from the current committed lab records'); return 1; }
    console.log(existsSync(out) ? 'EXP 028: results.json recomputes exactly; tamper control passes' : 'EXP 028: no results.json yet (expected before the window opens); pins and tamper control pass');
    return 0;
  }
  writeFileSync(out, text);
  console.log(`EXP 028: wrote ${out}`);
  return 0;
}

/** Whether `argv1` names this script: both paths compared after resolving symbolic links, as Node itself resolves the
 * entry script, so a run through a linked directory still runs main() instead of exiting 0 having checked nothing.
 * The entry is parsed as a URL first, so its scheme is read in any case (file:, FILE: and File: alike), and a file:
 * URL is read as the path it names. Any other value that parses as a URL is refused outright (another scheme is never
 * read as a path, even when its spelling would resolve to one), except a one-letter scheme, which is a Windows drive
 * path (C:\\...), not a URL. Anything else must be an existing path. An entry that is none of these (another scheme,
 * a file: URL that names no file on this system, or a path that does not exist) throws, so the run fails rather than
 * exiting 0 having checked nothing. The one exception is '-', the marker Node leaves in argv[1] when the entry script
 * is read from stdin: it is not a path, and a stdin script is never this file, so it is not the entry and an import
 * from such a script proceeds. */
export function isEntry(argv1, self = fileURLToPath(import.meta.url)) {
  if (!argv1 || argv1 === '-') return false;
  let url = null;
  try { url = new URL(argv1); } catch { /* not a URL: read as a path below */ }
  let given;
  if (url?.protocol === 'file:') given = fileURLToPath(url);
  else if (url && !/^[a-z]:$/i.test(url.protocol)) throw new Error(`the entry ${JSON.stringify(argv1)} is a ${url.protocol} URL, not a file: URL or a path, so whether it is this script cannot be told; refusing to exit 0 having checked nothing`);
  else if (existsSync(resolve(argv1))) given = resolve(argv1);
  else throw new Error(`the entry ${JSON.stringify(argv1)} is neither a file: URL nor an existing path, so whether it is this script cannot be told; refusing to exit 0 having checked nothing`);
  return realpathSync(self) === realpathSync(given);
}

let entry;
try { entry = isEntry(process.argv[1]); } catch (error) { console.error(`EXP 028: ${error.message}`); process.exit(1); }
if (entry) process.exit(main(process.argv.slice(2)));
