// Record v1: one run of a lab's check command on one machine class (scripts/schemas/odin-lab-record.schema.json).
// The lab runner (private, off the laptop) writes one per leg; a lab's record file embeds them. This checker is
// fail-closed: a record that misses the schema, or whose fields do not say what its hashes and commits say, is refused
// with every reason listed.
//
//   recordHash  sha256 (hex) of the canonical JSON of { format, version, lab, commit: commit.sha, command, inputs,
//               result }: keys sorted at every depth, no whitespace, UTF-8. What ran, on what, and what it printed;
//               never where or when (runner, machineClass, image, ranAt and the main check are left out), so two
//               machines that computed the same thing from the same commit hold the same recordHash.
//   replicatedOn  other machine classes whose run held this recordHash; differedOn: ones whose run did not. A
//               mismatch is recorded as such, never folded into replicatedOn.
//   commit      the commit that ran, the main head it was checked against, and `compare`: the status of a GitHub
//               compare with the commit as base and the main head as head (identical, ahead = main is ahead of it,
//               behind, diverged). This checker cannot read the private repository, so it checks that the
//               record's claims agree with each other, not the ancestry itself: onMain is true only when the
//               record's main check says the commit is part of main (identical or ahead), and identical only when
//               sha is mainHead. The org runners read the private repository AT main, so their records must say identical; only a
//               laptop record (checked by hand against GitHub's compare, as Lab 05's vendor step does) may say ahead.
//               The exceptions, by lab (PINNED_LABS): Lab 06 (review) runs at a pinned, reviewed commit of this
//               repository, and Lab 05 (rogue) may run the demo at the commit its record cites (vendored.commit), not
//               at the demo's moving main. Their org records name the real main head and say identical or ahead;
//               behind or diverged stays refused for every org record. A pinned record is still bound to what its
//               page cites, whatever commit it names: Lab 06 by its cited sources, checked by the lab runner's
//               publication step before it appends, and Lab 05 by its vendored files and state hash, checked by that
//               step and again by scripts/append-rogue-runs.mjs.
//
//   numbers     written as plain integers only (no fraction, exponent or -0), checked on the JSON text, so the
//               JavaScript and Python readers of one file hold the same values.
//
//   node scripts/lab-record.mjs <record.json> ...   exit 1 and every reason when any record is refused
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './json-schema-lite.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const RECORD_SCHEMA = join(here, 'schemas/odin-lab-record.schema.json');
const schema = JSON.parse(readFileSync(RECORD_SCHEMA, 'utf8'));
/** The one machine class each runner has (a class label, never a runner or host name). */
/** Each lab's one command and its input roles (the schema's closed lists, paired): a record of one lab never carries another's. */
export const LAB_SHAPES = {
  rogue: { command: "the demo's own check command", roles: ['runner', 'runs'] },
  review: { command: "the lab's own re-run kit", roles: ['frontier', 'nina'] },
  'red-build': { command: "the lab's own recount", roles: ['earlier', 'heldout', 'score', 'verdicts-a', 'verdicts-b'] },
  'measured-blind': { command: "the lab's own recount", roles: ['heldout1-manifest',  'heldout1-verdicts',  'heldout2-manifest',  'heldout2-verdicts',  'summary',  'tuning-manifest',  'tuning-verdicts',  'write-up'] },
};
/** The largest breach count a record may hold, so its JSON reads the same in every language. */
export const MAX_BREACHES = 1000000;
export const CLASS_OF = { 'github-hosted': 'ubuntu-latest', 'org-hosted': 'org-ci-heavy', laptop: 'mac' };

/** JSON with keys sorted at every depth and no whitespace (the same bytes as Python's sort_keys, compact separators). */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Every number in a record's JSON TEXT that is not written as a plain integer (a fraction, an exponent or -0):
 * JSON.parse reads `0.0` as 0 while Python keeps 0.0, so the two would hash it differently. [] when there is none.
 */
export function numberSpellingProblems(text, where = 'record') {
  const problems = [];
  // Strings are skipped whole (escapes included), so a digit inside one is never read as a number.
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const token = m[0];
    if (token.startsWith('"')) continue;
    if (!/^(0|-?[1-9]\d*)$/.test(token)) problems.push(`${where}: the number ${token} is not written as a plain integer`);
  }
  return problems;
}

/** The recordHash a record must hold. */
export function recordHash(record) {
  const { format, version, lab, commit, command, inputs, result } = record;
  return createHash('sha256').update(canonical({ format, version, lab, commit: commit.sha, command, inputs, result }), 'utf8').digest('hex');
}

function instant(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(iso ?? '');
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d && date.getUTCHours() === h && date.getUTCMinutes() === mi && date.getUTCSeconds() === s ? date : null;
}

/**
 * Labs whose org records may say "ahead": the runner checks a pinned commit, not the moving main. Lab 06 (review) runs
 * at a pinned, reviewed commit of this repository; Lab 05 (rogue) may run the demo at the commit its record cites. A
 * record of either still says identical when the pinned commit is the main head.
 */
export const PINNED_LABS = ['review', 'rogue'];

/** Every way `record` is not an honest record v1, as "<where>#<json pointer>: <reason>" lines; [] when it is one. */
export function recordProblems(record, where = 'record', now = new Date()) {
  const shape = validate(schema, record).map(p => `${where}#${p}`);
  if (shape.length) return shape;
  const problems = [];
  const at = (pointer, reason) => problems.push(`${where}#${pointer}: ${reason}`);
  const want = recordHash(record);
  if (record.recordHash !== want) at('/recordHash', `not the hash of what the record says ran (${want})`);

  const c = record.commit;
  if ((c.sha === c.mainHead) !== (c.compare === 'identical')) at('/commit/compare', 'does not agree with the commit and the main head');
  if (c.onMain !== (c.compare === 'identical' || c.compare === 'ahead')) at('/commit/onMain', `a commit whose main check says "${c.compare}" is ${c.onMain ? '' : 'not '}marked as on main`);
  if (record.runner !== 'laptop' && c.compare !== 'identical' && !(PINNED_LABS.includes(record.lab) && c.compare === 'ahead')) {
    at('/commit/compare', PINNED_LABS.includes(record.lab)
      ? `the ${record.runner} runner runs lab ${record.lab} at a pinned commit of main, so it is the main head or main is ahead of it`
      : `the ${record.runner} runner reads main, so its commit must be the main head`);
  }

  const r = record.result;
  // Integers past 2^53 serialise differently in JavaScript (1e+21) and Python, so recordHash would differ.
  if (!Number.isSafeInteger(r.breaches) || r.breaches > MAX_BREACHES) at('/result/breaches', `more than ${MAX_BREACHES}`);
  if (r.committed.length !== r.now.length) at('/result', 'committed and now are not the same length, so they cannot be compared');
  if (r.verdict !== (r.committed === r.now ? 'SAME' : 'DIFFERENT')) at('/result/verdict', 'not what its two hashes say');

  const labShape = LAB_SHAPES[record.lab];
  if (record.command !== labShape.command) at('/command', `not the command of lab ${record.lab}`);
  if (record.inputs.map(i => i.role).join('\n') !== labShape.roles.join('\n')) at('/inputs', `not the input roles of lab ${record.lab} (${labShape.roles.join(', ')})`);
  const roles = record.inputs.map(i => i.role);
  if (roles.join('\n') !== [...new Set(roles)].sort().join('\n')) at('/inputs', 'roles are not unique and in sorted order');

  const ran = instant(record.ranAt);
  if (!ran) at('/ranAt', 'not a real date and time');
  else if (ran > now) at('/ranAt', 'after the check');

  if (CLASS_OF[record.runner] !== record.machineClass) at('/machineClass', `not the machine class of the ${record.runner} runner`);

  const seen = new Set([record.machineClass]);
  for (const [list, same] of [['replicatedOn', true], ['differedOn', false]]) {
    record[list].forEach((x, i) => {
      if (seen.has(x.machineClass)) at(`/${list}/${i}/machineClass`, 'this record or another replica already names this machine class');
      seen.add(x.machineClass);
      if ((x.recordHash === record.recordHash) !== same) at(`/${list}/${i}/recordHash`, same ? 'a replica with a different recordHash is not a replication' : 'a run with the same recordHash did not differ');
    });
  }
  return problems;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  if (!files.length) { console.error('usage: node scripts/lab-record.mjs <record.json> ...'); process.exit(2); }
  const problems = files.flatMap(file => {
    try {
      const text = readFileSync(file, 'utf8');
      return [...numberSpellingProblems(text, file), ...recordProblems(JSON.parse(text), file)];
    } catch (e) { return [`${file}: ${e.message}`]; }
  });
  if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
  console.log(`${files.length} record(s): record v1, valid`);
}
