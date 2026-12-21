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
//   node experiments/canary-recall/analyse.mjs --table   print the per-class SOUND/GAPPED table
//
// Amendment 01 (amendment-01/amendment.json) rebinds this script. No mode prints a per-class figure (recall, false
// positives, verdict) unless a pinned amendment of this record authorizes publication of exactly the results.json
// bytes, by sha256; --check otherwise prints only whether its validation passed. The check's output goes to a public
// job summary, so printing a figure there would publish a result no amendment has authorized. Amendment 01
// authorizes none.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decoded, loadKnown, PATTERNS, scanPaths, scanText, settle } from '../../scripts/leak-gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
export const CLASSES = PATTERNS.map(([kind]) => kind);
export const AMENDMENT_FILE = join('amendment-01', 'amendment.json');
export const AMENDMENT_PIN = join('amendment-01', 'amendment.sha256');

export const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

/** A secret with empty term/canary tables: scanText/scanPaths can then only ever report a PATTERNS hit. This
 * script never reads, requests or needs the real LEAK_SCREEN_SECRET. */
export const noSecret = () => ({ salt: 'EXP-027-no-secret-used', kinds: new Map(), heads: new Set() });

/** Every way the committed pins no longer match the bytes on disk (empty when all hold). With an amendment, the
 * amendment's own bytes must match its pin, it must amend these pre-registration bytes, and its analysis.rebind must
 * lead from the frozen analysis.sha256 to the live script; the frozen pin alone no longer suffices then, and neither
 * does a rebind from any other hash. */
export function checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash, canariesBytes, pinnedCanariesHash, preregCanariesHash, amendmentText = null, pinnedAmendmentHash = null }) {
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
  const actualCanaries = sha256Hex(canariesBytes);
  if (actualCanaries !== pinnedCanariesHash) problems.push(`canaries.json (sha256 ${actualCanaries}) no longer matches its own pin, canaries.sha256 (${pinnedCanariesHash})`);
  if (actualCanaries !== preregCanariesHash) problems.push(`canaries.json (sha256 ${actualCanaries}) no longer matches preregistration.json#/canaries/sha256 (${preregCanariesHash})`);
  return problems;
}

/** Whether `re` matches anywhere in `text`, on a fresh copy (a shared /g regex would carry lastIndex between calls). */
const matches = (re, text) => new RegExp(re.source, re.flags.replace('g', '')).test(text);

/** Every match of `re` in `text`, as [start, end) spans, trying each start position in turn (a sticky copy: a
 * lookbehind still sees the whole line), so a match that overlaps another, which a global scan would skip, is found. */
function matchSpans(re, text) {
  const sticky = new RegExp(re.source, `${re.flags.replace(/[gy]/g, '')}y`);
  const spans = [];
  for (let i = 0; i < text.length; i++) {
    sticky.lastIndex = i;
    const m = sticky.exec(text);
    if (m) spans.push([i, i + m[0].length]);
  }
  return spans;
}

/** Where the declared value sits in its line: the [start, end) span of every occurrence of `value` in `line`. An
 * empty value occurs nowhere (it would otherwise "occur" at every position). */
export function valueSpans(line, value) {
  const spans = [];
  if (!value) return spans;
  for (let i = line.indexOf(value); i !== -1; i = line.indexOf(value, i + 1)) spans.push([i, i + value.length]);
  return spans;
}

/** Whether the span [start, end) lies inside one of `spans`. */
const inside = (spans, [start, end]) => spans.some(([s, e]) => start >= s && end <= e);

/** The scanner's readings of a text that its patterns run on, by the gate's own decoder: as written, decoded, and
 * decoded twice. Its other readings remove or space out tags, and plantingProblems refuses a line on which any of
 * these readings holds a "<", so those readings are these same texts. */
const READINGS = [text => text, decoded, text => decoded(decoded(text))];

/** Whether every match of `re` in every reading of `line` reads only the declared value: the reading of the line must
 * be the reading of the text before an occurrence, of the occurrence, and of the text after it, joined (no reference
 * or escape spans the value's edge), and each match must lie inside the occurrence's own part. A match that reads
 * any character from outside the value ("127.0.0.1%32" with value "127.0.0.1" decodes to "127.0.0.12") fails. */
function readsOnlyValue(re, line, spans) {
  for (const read of READINGS) {
    const whole = read(line);
    const parts = [];
    for (const [s, e] of spans) {
      const before = read(line.slice(0, s)), value = read(line.slice(s, e));
      if (before + value + read(line.slice(e)) === whole) parts.push([before.length, before.length + value.length]);
    }
    if (matchSpans(re, whole).some(m => !inside(parts, m))) return false;
  }
  return true;
}

/** How each canary is planted: its `line` is one line, holds no NUL (the scanner drops NUL characters, so it would
 * read a different line than the one declared), its declared `value` occurs in that line, and nothing on the line
 * but the declared value can raise its own class: every match of its class's pattern on the line, overlapping ones
 * included, lies inside an occurrence of the value, and so does every hit of its class that the gate's own scanner
 * reports on the line, in any of the scanner's readings (decoded references included); a line on which the
 * scanner reports its class must hold a match of the class's own pattern, inside the value; and every such hit must be
 * one the declared value raises when scanned on its own, at the same place; and every match of the class's pattern in
 * each of the scanner's readings (as written, decoded, decoded twice) must read only the value, so no hit reads text
 * outside it (the scanner reports where a hit starts, not where it ends). A line with a "<" in any of those readings
 * is refused: the scanner also reads it with tags removed, and a tag can join it to the next planted line. Recall
 * credits a hit of the
 * class anywhere on the line, as the pre-registration's metric says, so a value missing from its line would be
 * counted as planted without being there, and an unrelated match elsewhere on the line would earn the credit the
 * declared value did not ("see dir/Users/example and /Users/other" with value /Users/example: the value sits where
 * its pattern cannot match, and /Users/other does). */
export function plantingProblems(canariesDoc) {
  const problems = [];
  for (const [cls, list] of Object.entries(canariesDoc.classes)) {
    const [, re] = PATTERNS.find(([k]) => k === cls) ?? [];
    for (const c of list) {
      if (typeof c.line !== 'string' || typeof c.value !== 'string' || !c.value) { problems.push(`${c.id}: value and line must both be non-empty text`); continue; }
      // A tag can span a line break, and the scanner reads a tag as nothing or as a space, which can join a line to its
      // neighbour in the planted file; no "<" in any reading means no tag in any reading.
      if (READINGS.some(read => read(c.line).includes('<'))) problems.push(`${c.id}: line holds a "<" in one of the scanner's readings, which it also reads with tags removed`);
      if (c.line.includes('\n')) problems.push(`${c.id}: line is not single-line`);
      if (c.line.includes('\0')) problems.push(`${c.id}: line holds a NUL character, which the scanner drops`);
      const spans = valueSpans(c.line, c.value);
      if (!spans.length) { problems.push(`${c.id}: value does not occur in its planted line`); continue; }
      if (!re) continue;
      const scanned = scanText(c.line, noSecret(), new Map(), { patterns: true }).filter(h => h.kind === cls);
      const own = matchSpans(re, c.line);
      const valueHits = scanText(c.value, noSecret(), new Map(), { patterns: true }).filter(h => h.kind === cls).map(h => h.at);
      const alone = new Set(spans.flatMap(([s]) => valueHits.map(at => s + at)));
      if (own.some(m => !inside(spans, m)) || scanned.some(h => !inside(spans, [h.at, h.at + 1]))) problems.push(`${c.id}: line has a ${cls} match outside its declared value`);
      // A decoded reading maps its hit back to an offset only approximately (an unknown reference's characters all map
      // to its "&"), so a hit inside the value counts as the value's own only when the pattern itself matches there.
      else if (scanned.length && !own.length) problems.push(`${c.id}: the scanner reports ${cls} on the line, but its pattern matches nowhere in the declared value`);
      // The scanner names a hit by its first character only, so a decoded match that starts inside the value can still
      // read text past it ("127.0.0.1 &localhost%3A1" with value "127.0.0.1 &": the hit at "&" is "localhost:1").
      // So every hit of the class on the line must be one the declared value raises on its own, scanned by itself, at
      // the same place. That alone does not stop a hit that starts where the value's own does and reads past its end;
      // readsOnlyValue does.
      else if (scanned.some(h => !alone.has(h.at))) problems.push(`${c.id}: the scanner reports ${cls} on the line where the declared value, scanned on its own, raises none: the hit reads text outside the value`);
      // The scanner reports where a hit starts, not where it ends, so a match can share a start with the value's own
      // and still read past the value's end: every match in every reading must read the value alone.
      else if (!readsOnlyValue(re, c.line, spans)) problems.push(`${c.id}: a ${cls} match in one of the scanner's readings of the line reads text outside the declared value`);
    }
  }
  return problems;
}

/** Every canary is planted (plantingProblems), and both its value and the whole line it is planted in match its own
 * class's pattern and no other class's. With plantingProblems, a line that matches its own class's pattern at all
 * matches it only inside the declared value. Re-checked here (not just trusted from generation time) so a PATTERNS
 * change that widens or narrows a class is caught, and so a line that would also raise another class's hit is refused. */
export function selfValidate(canariesDoc) {
  const problems = plantingProblems(canariesDoc);
  for (const [cls, list] of Object.entries(canariesDoc.classes)) {
    const [, re] = PATTERNS.find(([k]) => k === cls) ?? [];
    if (!re) { problems.push(`canaries.json names an unknown class ${cls}`); continue; }
    for (const c of list) {
      if (typeof c.line !== 'string' || typeof c.value !== 'string') continue;
      for (const [what, text] of [['value', c.value], ['line', c.line]]) {
        if (!matches(re, text)) problems.push(`${c.id}: ${what} does not match its own class's pattern`);
        for (const [otherCls, otherRe] of PATTERNS) if (otherCls !== cls && matches(otherRe, text)) problems.push(`${c.id}: ${what} also matches ${otherCls}`);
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
  const planting = plantingProblems(canariesDoc);
  if (planting.length) throw new Error(`canary-recall: refusing to measure recall on canaries that are not planted as declared: ${planting.join('; ')}`);
  const prevCwd = process.cwd();
  process.chdir(tmpdir());
  let dirRel;
  try {
    dirRel = mkdtempSync('exp-027-');
    for (const [cls, list] of Object.entries(canariesDoc.classes)) writeFileSync(join(dirRel, `${cls}.txt`), `${list.map(c => c.line).join('\n')}\n`);
    const scanned = scanPaths([dirRel], secret, { patterns: true });
    const perClass = {};
    for (const [cls, list] of Object.entries(canariesDoc.classes)) {
      // Exactly this class's file, never a suffix match: another class's file name could end the same way.
      const inFile = scanned.hits.filter(h => h.file === join(dirRel, `${cls}.txt`));
      const caughtLines = new Set(inFile.filter(h => h.kind === cls).map(h => h.line));
      const crossClassHits = inFile.filter(h => h.kind !== cls).map(h => ({ line: h.line, kind: h.kind }));
      // As the pre-registration's metric says: a hit of the class anywhere on the canary's line. plantingProblems has
      // already refused any line on which something other than the declared value could raise that class.
      const caught = list.filter((c, i) => caughtLines.has(i + 1)).length;
      // `planted` counts placements; distinctValues counts the different values among them (canaries.json repeats some:
      // its 43 private-key placements carry 7 distinct header values), so recall is a share of placements.
      perClass[cls] = { planted: list.length, distinctValues: new Set(list.map(c => c.value)).size, caught, recall: Math.round((caught / list.length) * 1000) / 1000, crossClassHits };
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
    return `| ${cls} | ${c.caught}/${c.planted} (${c.recall}) | ${c.distinctValues} | ${c.falsePositives} | ${c.verdict} |`;
  });
  return ['| class | recall (caught/placements) | distinct values | false positives | verdict |', '| --- | --- | --- | --- | --- |', ...rows].join('\n');
}

/** Whether a pinned amendment authorizes publishing exactly these results.json bytes: its `results` names
 * authorized: true and their sha256. Anything else -- no amendment, authorized false, another file -- is no. */
export function resultsAuthorized(amendment, resultsBytes) {
  const r = amendment?.results;
  return Boolean(r && r.authorized === true && typeof r.sha256 === 'string' && resultsBytes != null && r.sha256 === sha256Hex(resultsBytes));
}

/** What a mode prints, as { code, out: [stdout lines], err: [stderr lines] }. Pure. `committed` is results.json's
 * text, or null when there is none. A per-class figure (the table) is printed only when `amendment` authorizes the
 * results bytes in question (resultsAuthorized); otherwise only a validation status is. */
export function report(mode, { result, committed = null, amendment = null }) {
  const text = `${JSON.stringify(result, null, 1)}\n`;
  const withheld = 'no amendment of this record authorizes publishing these results, so no per-class figure is printed';
  if (mode === '--table') {
    return resultsAuthorized(amendment, text) ? { code: 0, out: [markdownTable(result)], err: [] } : { code: 1, out: [], err: [`EXP 027: ${withheld}`] };
  }
  if (mode === '--check') {
    if (committed !== null && committed !== text) return { code: 1, out: [], err: ['EXP 027: results.json is not what the analysis computes from canaries.json and the current tree'] };
    if (committed === null) return { code: 0, out: ['EXP 027: pins and self-validation pass; the analysis ran; no results.json is committed, and no result is printed'], err: [] };
    return resultsAuthorized(amendment, committed)
      ? { code: 0, out: ['EXP 027: results.json recomputes exactly', markdownTable(result)], err: [] }
      : { code: 0, out: [`EXP 027: results.json recomputes exactly; ${withheld}`], err: [] };
  }
  return { code: 0, out: resultsAuthorized(amendment, text) ? [markdownTable(result)] : [`EXP 027: ${withheld}`], err: [] };
}

/** The live pins of this record's own directory, with amendment 01 (which must exist): -> { problems, amendment }. */
export function pinProblems(dir = HERE, analysePath = fileURLToPath(import.meta.url)) {
  const first = text => text.trim().split(/\s+/)[0];
  const preregText = readFileSync(join(dir, 'preregistration.json'), 'utf8');
  let prereg;
  try { prereg = JSON.parse(preregText); } catch { return { problems: ['preregistration.json is not valid JSON'], amendment: null }; }
  if (!existsSync(join(dir, AMENDMENT_FILE)) || !existsSync(join(dir, AMENDMENT_PIN))) return { problems: [`${AMENDMENT_FILE} or its pin ${AMENDMENT_PIN} is missing: this script is bound by that amendment`], amendment: null };
  const amendmentText = readFileSync(join(dir, AMENDMENT_FILE), 'utf8');
  const problems = checkPins({
    preregText, pinnedPreregHash: first(readFileSync(join(dir, 'preregistration.sha256'), 'utf8')),
    analyseBytes: readFileSync(analysePath), pinnedAnalyseHash: prereg.analysis?.sha256,
    canariesBytes: readFileSync(join(dir, 'canaries.json')), pinnedCanariesHash: first(readFileSync(join(dir, 'canaries.sha256'), 'utf8')), preregCanariesHash: prereg.canaries?.sha256,
    amendmentText, pinnedAmendmentHash: first(readFileSync(join(dir, AMENDMENT_PIN), 'utf8')),
  });
  return { problems, amendment: problems.length ? null : JSON.parse(amendmentText) };
}

function main(argv) {
  const { problems, amendment } = pinProblems();
  if (problems.length) { console.error(`EXP 027: ${problems.join('; ')}`); return 1; }

  const canariesDoc = JSON.parse(readFileSync(join(HERE, 'canaries.json'), 'utf8'));
  const svProblems = selfValidate(canariesDoc);
  if (svProblems.length) { console.error(`EXP 027: canaries.json no longer self-validates:\n  ${svProblems.join('\n  ')}`); return 1; }

  const result = analyse(canariesDoc);
  const out = join(HERE, 'results.json');
  const mode = argv.includes('--table') ? '--table' : argv.includes('--check') ? '--check' : 'write';
  if (mode === 'write') {
    writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
    console.log(`EXP 027: wrote ${out}`);
  }
  const printed = report(mode, { result, committed: mode === '--check' && existsSync(out) ? readFileSync(out, 'utf8') : null, amendment });
  for (const line of printed.out) console.log(line);
  for (const line of printed.err) console.error(line);
  return printed.code;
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
try { entry = isEntry(process.argv[1]); } catch (error) { console.error(`EXP 027: ${error.message}`); process.exit(1); }
if (entry) process.exit(main(process.argv.slice(2)));
