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
//                                                                               gap, fails only on a real BROKEN lab
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DAY_MS = 86400000;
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

/** Every way the committed pins no longer match what is actually on disk (empty when both hold). Same discipline
 * as EXP 023's checkPins: a real re-hash of the live bytes, never an echo of a sidecar's own claim. */
export function checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash }) {
  const problems = [];
  const actualPrereg = sha256Hex(preregText);
  if (actualPrereg !== pinnedPreregHash) problems.push(`preregistration.json (sha256 ${actualPrereg}) no longer matches its own pin, preregistration.sha256 (${pinnedPreregHash})`);
  const actualAnalyse = sha256Hex(analyseBytes);
  if (actualAnalyse !== pinnedAnalyseHash) problems.push(`analyse.mjs (sha256 ${actualAnalyse}) no longer matches preregistration.json#/analysis/sha256 (${pinnedAnalyseHash})`);
  return problems;
}

/** Every in-window UTC day (window.to excluded), 'YYYY-MM-DD', ascending. */
export function windowDays(fromMs, toMs) {
  const out = [];
  for (let t = fromMs; t < toMs; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** -> runs[] of one lab's published record, or [] if the record or its runs are missing/malformed. Never throws:
 * a lab with no runs yet is reported as zero coverage, not a crash. */
export function readLabRuns(lab, root = ROOT) {
  const path = join(root, 'site', 'data', 'labs', lab, 'record.json');
  if (!existsSync(path)) return [];
  let record;
  try { record = JSON.parse(readFileSync(path, 'utf8')); } catch { return []; }
  return Array.isArray(record.runs) ? record.runs : [];
}

/** One lab's forward-bound result over [fromMs, toMs). Precedence: BROKEN, then GAPPED, then SOUND -- the first
 * that holds is reported; the others are never consulted once one matches. */
export function analyseLab(runs, { fromMs, toMs, minCoverage }) {
  const days = windowDays(fromMs, toMs);
  const byDay = new Map(days.map(d => [d, []]));
  for (const r of runs) {
    const t = Date.parse(r?.ranAt ?? '');
    if (!Number.isFinite(t) || t < fromMs || t >= toMs) continue;
    const day = String(r.ranAt).slice(0, 10);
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
  const analyseBytes = readFileSync(fileURLToPath(import.meta.url));
  const pinProblems = checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash: prereg.analysis.sha256 });
  if (pinProblems.length) { console.error(`EXP 028: ${pinProblems.join('; ')}`); return 1; }

  const tamper = tamperCheck(Buffer.from(preregText), pinnedPreregHash);
  if (!tamper.pass) console.error(`EXP 028: tamper control failed -- unflipped verdict ${tamper.sameVerdict}, flipped verdict ${tamper.tamperedVerdict} (both must read SAME then DIFFERENT)`);

  if (argv.includes('--tamper-check')) {
    console.log(`EXP 028 tamper control: unflipped ${tamper.sameVerdict}, flipped ${tamper.tamperedVerdict} -- ${tamper.pass ? 'PASS' : 'FAIL'}`);
    return tamper.pass ? 0 : 1;
  }

  const labRunsByLab = {};
  for (const lab of LABS) labRunsByLab[lab] = readLabRuns(lab);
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

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) process.exit(main(process.argv.slice(2)));
