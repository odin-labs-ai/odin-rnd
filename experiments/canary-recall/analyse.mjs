// EXP 027 analysis. Imports scripts/leak-gate.mjs's own exported scanner directly -- never a re-implementation --
// and calls it two ways, both read-only: (1) over a disposable temporary directory holding only this record's
// planted, fictional canaries (recall, per class); (2) over the real tracked tree in place, enumerated the same way
// the gate's own --tree mode enumerates it, but with patterns:true -- a research check, not a duplicate of the
// real "Source screen" (leak-screen-pr.yml), which runs --tree with patterns:false on purpose (its own comment:
// "the source tree, where synthetic paths and addresses are test fixtures"). False positives, per class, excluding
// scripts/leak-gate-known.json's already-reviewed, non-dist rows (there are none of those today; see
// preregistration.json#/calibration). No secret is loaded: the in-memory `secret` object this script builds has
// empty term/canary tables, so only the seven machine-shaped PATTERNS classes can ever produce a hit.
//
//   node experiments/canary-recall/analyse.mjs           recompute, write results.json
//   node experiments/canary-recall/analyse.mjs --check   recompute and exit 1 unless it matches results.json
//   node experiments/canary-recall/analyse.mjs --table   print the per-class SOUND/GAPPED table (for the PR body)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKnown, PATTERNS, scanPaths, settle } from '../../scripts/leak-gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
export const CLASSES = PATTERNS.map(([kind]) => kind);

export const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

/** A secret with empty term/canary tables: scanText/scanPaths can then only ever report a PATTERNS hit. This
 * script never reads, requests or needs the real LEAK_SCREEN_SECRET. */
export const noSecret = () => ({ salt: 'EXP-027-no-secret-used', kinds: new Map(), heads: new Set() });

export function checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash, canariesBytes, pinnedCanariesHash, preregCanariesHash }) {
  const problems = [];
  const actualPrereg = sha256Hex(preregText);
  if (actualPrereg !== pinnedPreregHash) problems.push(`preregistration.json (sha256 ${actualPrereg}) no longer matches its own pin, preregistration.sha256 (${pinnedPreregHash})`);
  const actualAnalyse = sha256Hex(analyseBytes);
  if (actualAnalyse !== pinnedAnalyseHash) problems.push(`analyse.mjs (sha256 ${actualAnalyse}) no longer matches preregistration.json#/analysis/sha256 (${pinnedAnalyseHash})`);
  const actualCanaries = sha256Hex(canariesBytes);
  if (actualCanaries !== pinnedCanariesHash) problems.push(`canaries.json (sha256 ${actualCanaries}) no longer matches its own pin, canaries.sha256 (${pinnedCanariesHash})`);
  if (actualCanaries !== preregCanariesHash) problems.push(`canaries.json (sha256 ${actualCanaries}) no longer matches preregistration.json#/canaries/sha256 (${preregCanariesHash})`);
  return problems;
}

/** Every canary matches only its own class's pattern, and no canary matches a different class's pattern. Re-checked
 * here (not just trusted from generation time) so a PATTERNS change that widens or narrows a class is caught. */
export function selfValidate(canariesDoc) {
  const problems = [];
  for (const [cls, list] of Object.entries(canariesDoc.classes)) {
    const [, re] = PATTERNS.find(([k]) => k === cls) ?? [];
    if (!re) { problems.push(`canaries.json names an unknown class ${cls}`); continue; }
    for (const c of list) {
      if (c.line.includes('\n')) problems.push(`${c.id}: line is not single-line`);
      const own = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
      if (!own.test(c.value)) problems.push(`${c.id}: value does not match its own class's pattern`);
      for (const [otherCls, otherRe] of PATTERNS) {
        if (otherCls === cls) continue;
        const other = new RegExp(otherRe.source, otherRe.flags.includes('g') ? otherRe.flags : `${otherRe.flags}g`);
        if (other.test(c.value)) problems.push(`${c.id}: value also matches ${otherCls}`);
      }
    }
  }
  return problems;
}

/** Recall per class: plants every class's canaries into one temporary file per class (line N+1 is canary index N,
 * 0-based), scans that disposable directory read-only, then removes it. Never writes under this repository.
 *
 * scanPaths() names every hit by a path it derives from the FILE's own path (scripts/leak-gate.mjs: "a path that
 * itself holds a leak is never printed"), and os.tmpdir() sits under the current user's own account directory on
 * every platform this runs on -- exactly the home-path class's own pattern. Left alone, EVERY hit from EVERY file
 * would be mis-labelled as a redacted home-path hit on the directory's own name, not the class the content
 * actually matches (caught empirically: the first run of this script showed 0/43 recall on all seven classes at
 * once). So this temporarily chdirs into the OS temp directory
 * and makes the scratch directory with a RELATIVE prefix, so every path scanPaths sees and reports is a short
 * relative name ('exp-027-xxxxxx/<class>.txt') that cannot itself match any of the seven patterns. */
export function measureRecall(canariesDoc, secret = noSecret()) {
  const prevCwd = process.cwd();
  process.chdir(tmpdir());
  let dirRel;
  try {
    dirRel = mkdtempSync('exp-027-');
    for (const [cls, list] of Object.entries(canariesDoc.classes)) writeFileSync(join(dirRel, `${cls}.txt`), `${list.map(c => c.line).join('\n')}\n`);
    const scanned = scanPaths([dirRel], secret, { patterns: true });
    const perClass = {};
    for (const [cls, list] of Object.entries(canariesDoc.classes)) {
      const inFile = scanned.hits.filter(h => h.file.endsWith(`${cls}.txt`));
      const caughtLines = new Set(inFile.filter(h => h.kind === cls).map(h => h.line));
      const crossClassHits = inFile.filter(h => h.kind !== cls).map(h => ({ line: h.line, kind: h.kind }));
      const caught = list.filter((c, i) => caughtLines.has(i + 1)).length;
      perClass[cls] = { planted: list.length, caught, recall: Math.round((caught / list.length) * 1000) / 1000, crossClassHits };
    }
    return perClass;
  } finally {
    if (dirRel) rmSync(join(tmpdir(), dirRel), { recursive: true, force: true });
    process.chdir(prevCwd);
  }
}

/** Every path `git ls-files` tracks in `root`, relative to `root` -- the same enumeration scripts/leak-gate.mjs's
 * own --tree mode uses (it is run with the pull request's tree as its own cwd). Relative, on purpose: an absolute
 * path would embed this checkout's own location, which on a GitHub-hosted runner sits under the runner account's
 * own directory -- a home-path match, for the same reason measureRecall() above had to stop using absolute temp
 * paths. */
export function trackedPaths(root = ROOT) {
  let raw;
  try { raw = execFileSync('git', ['-C', root, 'ls-files', '-z'], { maxBuffer: 1 << 28 }); } catch { throw new Error('canary-recall: git ls-files failed'); }
  const paths = [];
  for (let at = 0; at < raw.length;) {
    const end = raw.indexOf(0, at), bytes = raw.subarray(at, end < 0 ? raw.length : end);
    at = (end < 0 ? raw.length : end) + 1;
    if (bytes.length) paths.push(bytes.toString('utf8'));
  }
  return paths;
}

/** False positives per class: scans the real tracked tree in place (no copy -- scanning never writes), then
 * subtracts scripts/leak-gate-known.json's already-reviewed, non-dist rows via the gate's own settle(). Chdirs
 * into `root` for the scan (see trackedPaths() above for why: scanPaths names every hit from the file's own path,
 * and this call's paths are relative to `root`, so the scan must run with `root` as the process's own cwd). */
export function measureFalsePositives(secret = noSecret(), { root = ROOT } = {}) {
  const prevCwd = process.cwd();
  let scanned;
  try {
    process.chdir(root);
    scanned = scanPaths(trackedPaths(root), secret, { patterns: true });
  } finally {
    process.chdir(prevCwd);
  }
  const known = loadKnown(readFileSync(join(root, 'scripts', 'leak-gate-known.json'), 'utf8'), null).filter(row => !row.file.startsWith('dist/'));
  const { fresh, stale } = settle(scanned.hits, known);
  const perClass = {};
  for (const cls of CLASSES) perClass[cls] = fresh.filter(h => h.kind === cls).length;
  return { perClass, staleKnownRows: stale.length, filesScanned: scanned.files };
}

export const classify = (recall, falsePositives) => (recall === 1 && falsePositives === 0 ? 'SOUND' : 'GAPPED');

export function analyse(canariesDoc, { root = ROOT, secret = noSecret() } = {}) {
  const recall = measureRecall(canariesDoc, secret);
  const fp = measureFalsePositives(secret, { root });
  const perClass = {};
  for (const cls of CLASSES) perClass[cls] = { ...recall[cls], falsePositives: fp.perClass[cls], verdict: classify(recall[cls].recall, fp.perClass[cls]) };
  return { experiment: 'EXP 027', filesScanned: fp.filesScanned, staleKnownRows: fp.staleKnownRows, perClass };
}

export function markdownTable(result) {
  const rows = CLASSES.map(cls => {
    const c = result.perClass[cls];
    return `| ${cls} | ${c.caught}/${c.planted} (${c.recall}) | ${c.falsePositives} | ${c.verdict} |`;
  });
  return ['| class | recall | false positives | verdict |', '| --- | --- | --- | --- |', ...rows].join('\n');
}

function main(argv) {
  const preregText = readFileSync(join(HERE, 'preregistration.json'), 'utf8');
  const prereg = JSON.parse(preregText);
  const pinnedPreregHash = readFileSync(join(HERE, 'preregistration.sha256'), 'utf8').trim().split(/\s+/)[0];
  const analyseBytes = readFileSync(fileURLToPath(import.meta.url));
  const canariesBytes = readFileSync(join(HERE, 'canaries.json'));
  const pinnedCanariesHash = readFileSync(join(HERE, 'canaries.sha256'), 'utf8').trim().split(/\s+/)[0];
  const pinProblems = checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash: prereg.analysis.sha256, canariesBytes, pinnedCanariesHash, preregCanariesHash: prereg.canaries.sha256 });
  if (pinProblems.length) { console.error(`EXP 027: ${pinProblems.join('; ')}`); return 1; }

  const canariesDoc = JSON.parse(canariesBytes.toString('utf8'));
  const svProblems = selfValidate(canariesDoc);
  if (svProblems.length) { console.error(`EXP 027: canaries.json no longer self-validates:\n  ${svProblems.join('\n  ')}`); return 1; }

  const result = analyse(canariesDoc);

  if (argv.includes('--table')) { console.log(markdownTable(result)); return 0; }

  const text = `${JSON.stringify(result, null, 1)}\n`;
  const out = join(HERE, 'results.json');
  if (argv.includes('--check')) {
    if (existsSync(out) && readFileSync(out, 'utf8') !== text) { console.error('EXP 027: results.json is not what the frozen analysis computes from canaries.json and the current tree'); return 1; }
    console.log(existsSync(out) ? 'EXP 027: results.json recomputes exactly' : 'EXP 027: pins and self-validation pass (no results.json committed yet)');
    console.log(markdownTable(result));
    return 0;
  }
  writeFileSync(out, text);
  console.log(`EXP 027: wrote ${out}`);
  console.log(markdownTable(result));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) process.exit(main(process.argv.slice(2)));
