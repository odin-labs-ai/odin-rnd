// Compare our re-runs of Freefall's speed tables with upstream's raw runs, like for like only.
//
//   node scripts/freefall-compare.mjs --runs <dir> [--runs <dir> ...] [--upstream <full clone>] [--out <file>]
//
// Each <dir> holds files written by scripts/freefall-rerun.mjs: <id>.json (the raw result, as upstream's script wrote
// it) and <id>.manifest.json. For a table in research/freefall/tables.json the tool compares, per scenario:
//   counted   success count and planner calls (end-of-speech tables: cut-off and no-end counts). These decide the
//             verdict: SAME when every count equals upstream's, UNRESOLVED otherwise. A count that differs between our
//             Linux run and upstream's macOS run cannot tell a code difference from an operating-system difference, so
//             it is never called DIFFERENT; the table and scenario are named as a question for the maintainer.
//   measured  p50 and p95 of each clock, frames to model, with the delta. Timings depend on the machine; they are
//             reported with n and both machines, never folded into the verdict.
// Upstream's raw file is read at the table's candidate commit (the commit that added it). A run is compared only when
// its manifest names that same commit, the map marks the table re-runnable, the command and n are the published ones,
// both raw files carry the same arguments (the output label aside) and every scenario holds n well-formed runs on both
// sides. A field that is missing or of the wrong type is refused, never read as zero. Any other pairing gets no
// verdict; a today's-code run gets none either, and only when its commit and id are the map's.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE, addedIn, upstreamClone, upstreamFile } from './freefall-upstream.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const COMMAND = 'node scripts/freefall-compare.mjs';
export const CLOCKS = ['endpoint', 'feedback', 'pointer', 'action', 'answer', 'done'];
// The raw file's arguments that may differ between two runs of the same command: the output label only. Upstream's
// script leaves --scratch out of the raw file (a test reads that line at each commit, with a clone at hand).
const OUTPUT_ARGS = new Set(['label']);

/** Nearest-rank percentile of the numbers (null entries skipped); null when there are none. Same method on both sides. */
export function percentile(values, p) {
  const s = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (!s.length) return null;
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
}

const mean = (xs) => (xs.length ? Math.round((10 * xs.reduce((a, b) => a + b, 0)) / xs.length) / 10 : null);
const delta = (ours, theirs) => (typeof ours === 'number' && typeof theirs === 'number' ? ours - theirs : null);

/** Why a raw file cannot be counted for `kind` with `n` runs per scenario (empty when it can). */
export function rawProblems(raw, kind, n) {
  const problems = [];
  if (!raw || typeof raw !== 'object' || !raw.results || typeof raw.results !== 'object' || Array.isArray(raw.results)) return ['no results object'];
  const names = Object.keys(raw.results);
  if (!names.length) return ['no scenario'];
  for (const name of names) {
    const runs = raw.results[name];
    if (!Array.isArray(runs)) {
      problems.push(`${name}: not a list of runs`);
      continue;
    }
    if (n !== undefined && runs.length !== n) problems.push(`${name}: ${runs.length} runs, not ${n}`);
    // The frames counter is on every run of a scenario or on none (older bench scripts write none).
    const isRun = (r) => r && typeof r === 'object' && !Array.isArray(r);
    if (kind !== 'replay' && runs.some((r) => isRun(r) && 'model_frames' in r) && !runs.every((r) => isRun(r) && 'model_frames' in r)) problems.push(`${name}: model_frames on some runs only`);
    for (const [i, r] of runs.entries()) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        problems.push(`${name}[${i}]: not a run object`);
        continue;
      }
      const bad = (field, want) => problems.push(`${name}[${i}].${field}: not ${want}`);
      if (kind === 'replay') {
        if (typeof r?.cut_off !== 'boolean') bad('cut_off', 'a boolean');
        if (typeof r?.no_end !== 'boolean') bad('no_end', 'a boolean');
        if (r?.endpoint_ms !== null && typeof r?.endpoint_ms !== 'number') bad('endpoint_ms', 'a number or null');
      } else {
        if (typeof r?.ok !== 'boolean') bad('ok', 'a boolean');
        if ('model_frames' in (r ?? {}) && typeof r.model_frames !== 'number') bad('model_frames', 'a number');
        if (!Number.isInteger(r?.planner_turns) || r.planner_turns < 0) bad('planner_turns', 'a count');
        for (const c of CLOCKS) if (r?.[`${c}_ms`] !== null && typeof r?.[`${c}_ms`] !== 'number') bad(`${c}_ms`, 'a number or null');
      }
    }
  }
  return problems;
}

/** What one well-formed raw file says per scenario (speed) or per audio (replay): counts and timings. */
export function summarise(raw, kind) {
  const out = {};
  for (const [name, runs] of Object.entries(raw.results)) {
    if (kind === 'replay') {
      out[name] = {
        n: runs.length,
        counted: { cutOff: runs.filter((r) => r.cut_off).length, noEnd: runs.filter((r) => r.no_end).length },
        measured: { endpoint: { p50: percentile(runs.map((r) => r.endpoint_ms), 50), p95: percentile(runs.map((r) => r.endpoint_ms), 95) } },
      };
    } else {
      const measured = {};
      for (const c of CLOCKS) {
        const xs = runs.map((r) => r[`${c}_ms`]);
        measured[c] = { p50: percentile(xs, 50), p95: percentile(xs, 95) };
      }
      const frames = runs.map((r) => r.model_frames).filter((v) => typeof v === 'number');
      measured.framesToModel = frames.length === runs.length ? mean(frames) : null;
      out[name] = { n: runs.length, counted: { success: runs.filter((r) => r.ok).length, plannerCalls: runs.reduce((a, r) => a + r.planner_turns, 0) }, measured };
    }
  }
  return out;
}

// Which scenarios carry the frames counter (on all their runs, per rawProblems).
const framesOf = (raw) => Object.keys(raw.results).filter((k) => raw.results[k].some((r) => 'model_frames' in r)).sort().join(',');
/** The only offline-check line that lets a run count: loopback alone, and a connection out unreachable. */
export const offlineCheckPasses = (line) => /^offline-check: interfaces lo; connect out ENETUNREACH$/.test(line);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
/** Why a manifest's own evidence does not hold: its id, machine and window, the offline check, and the raw file's
 *  sha256 when its bytes are given. */
export function manifestProblems(manifest, rawBytes) {
  const problems = [];
  if (typeof manifest?.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.id)) problems.push('the manifest id is not a plain run id');
  for (const k of ['machineClass', 'platform']) if (typeof manifest?.[k] !== 'string' || !manifest[k].trim()) problems.push(`the manifest names no ${k}`);
  if (manifest?.image !== IMAGE) problems.push('the manifest does not name the pinned image');
  if (!ISO.test(manifest?.startedAt ?? '') || !ISO.test(manifest?.endedAt ?? '') || manifest.startedAt > manifest.endedAt) problems.push('the manifest has no run window');
  const line = manifest?.network?.offlineCheck;
  if (manifest?.network?.bench !== 'none' || typeof line !== 'string' || !offlineCheckPasses(line)) problems.push('the manifest records no passing offline check');
  if (rawBytes !== undefined && createHash('sha256').update(rawBytes).digest('hex') !== manifest?.rawSha256) problems.push('the raw file is not the one the manifest names (sha256)');
  return problems;
}

// The names a raw file may hold, pinned from upstream's page and bench script: the speed scenarios, and the
// end-of-speech audios (the five fixture recordings plus pause, trailing, scroll+fan and scroll+cough).
export const SCENARIOS = ['search', 'answer', 'scroll', 'find', 'click'];
export const REPLAY_AUDIOS = ['answer', 'click', 'find', 'pause', 'scroll', 'search', 'trailing', 'scroll+cough', 'scroll+fan'];
// The fields of a raw file's args the kit itself sets (the output label); every other field is compared.
export const KIT_ADDED_ARGS = ['label'];

/** The command's flags: `--stt-ms 0` is stt_ms "0", a bare flag is true. */
export function commandArgs(command) {
  const words = command.split(' ').filter(Boolean);
  const at = words.indexOf('scripts/bench_speed.py');
  const out = {};
  for (let i = at + 1; i < words.length; i++) {
    if (!words[i].startsWith('--')) throw new Error(`${command}: a value without a flag`);
    const key = words[i].slice(2).replaceAll('-', '_');
    if (i + 1 < words.length && !words[i + 1].startsWith('--')) out[key] = words[++i];
    else out[key] = true;
  }
  return out;
}

/** The full effective args a run of `command` records, from pinned defaults: each flag overrides its default, typed
 *  like the default (a number stays a number); an unknown flag throws. */
export function effectiveArgs(command, defaults) {
  const out = { ...defaults };
  for (const [k, v] of Object.entries(commandArgs(command))) {
    if (!Object.hasOwn(defaults, k)) throw new Error(`${command}: --${k} is not one of the pinned arguments`);
    out[k] = v === true ? true : typeof defaults[k] === 'number' ? Number(v) : v;
  }
  return out;
}

const sameSet = (have, want) => have.length === want.length && [...have].sort().every((x, i) => x === [...want].sort()[i]);

/** Why a raw file is not a run with these effective args: every field of args (the kit's own fields aside) deep-equal
 *  to `expected`, n runs, and exactly the scenarios those args select, each a pinned name (compared as arrays). */
export function commandProblems(raw, expected, n, kind) {
  const problems = [];
  const args = raw?.args ?? {};
  const keys = [...new Set([...Object.keys(args), ...Object.keys(expected)])].filter((k) => !KIT_ADDED_ARGS.includes(k)).sort();
  for (const k of keys) if (JSON.stringify(args[k]) !== JSON.stringify(expected[k])) problems.push(`args.${k} is ${JSON.stringify(args[k])}, expected ${JSON.stringify(expected[k])}`);
  if (args.runs !== n) problems.push(`args.runs is ${JSON.stringify(args.runs)}, not ${n}`);
  const names = Object.keys(raw?.results ?? {});
  const known = kind === 'replay' ? REPLAY_AUDIOS : SCENARIOS;
  for (const name of names) if (!known.includes(name)) problems.push(`scenario ${JSON.stringify(name)} is not a known name`);
  const want = kind === 'replay' ? REPLAY_AUDIOS : expected.scenario === 'all' ? SCENARIOS : [expected.scenario];
  if (!sameSet(names, want)) problems.push(`scenarios ${JSON.stringify(names)}, the args select ${JSON.stringify(want)}`);
  return problems;
}

/** The effective args a run is held to: upstream's own raw args for a compared table, the pinned defaults plus the
 *  command's flags for a today's-code run. */
export const expectedArgsFor = ({ map, entry, today, theirs }) => (entry ? Object.fromEntries(Object.entries(theirs.args).filter(([k]) => !KIT_ADDED_ARGS.includes(k))) : effectiveArgs(today.command, map.todaysCode.defaultArgs));

const argsWithout = (args) => Object.fromEntries(Object.entries(args ?? {}).filter(([k]) => !OUTPUT_ARGS.has(k)).sort(([a], [b]) => a.localeCompare(b)));

/**
 * One comparison. `entry` is the map's table, or null for a run the map does not list as a table.
 * Returns { verdict: 'SAME' | 'UNRESOLVED' | null, why, scenarios? }.
 */
export function compareRun({ map, entry, manifest, ours, theirs, evidence }) {
  // The manifest's own evidence is always checked here; a caller adds the raw file's sha256 check (compareDirs does).
  // The machine the manifest names must be the one the raw file itself records.
  evidence = [...new Set([...manifestProblems(manifest), ...(evidence ?? [])])];
  if (ours && manifest.platform !== ours.machine) evidence.push("the manifest's platform is not the machine the raw file records");
  const base = {
    id: manifest.id,
    upstreamCommit: manifest.upstreamCommit,
    command: manifest.command,
    n: manifest.n,
    window: { start: manifest.startedAt, end: manifest.endedAt },
    ourMachine: `${manifest.machineClass} (${manifest.platform})`,
  };
  if (!entry) {
    const today = map.todaysCode.runs.find((r) => r.id === manifest.id);
    if (!today || manifest.upstreamCommit !== map.todaysCode.commit || manifest.command !== today.command || manifest.n !== today.n) {
      return { ...base, verdict: null, why: 'not a table of the map and not one of its today\'s-code runs on the pinned commit' };
    }
    const problems = ours ? [...rawProblems(ours, today.kind, today.n), ...commandProblems(ours, expectedArgsFor({ map, today }), today.n, today.kind)] : ['no raw file'];
    if (problems.length || evidence.length) return { ...base, label: "today's code", verdict: null, why: `not a usable run: ${[...evidence, ...problems].slice(0, 5).join('; ')}` };
    return { ...base, label: "today's code", verdict: null, why: "today's code: never compared with a table recorded on another code state" };
  }
  const expected = map.publishingCommits[entry.publishedIn]?.commit;
  if (entry.status !== 'candidate') return { ...base, table: entry.id, verdict: null, why: 'the map marks this table not re-runnable' };
  if (manifest.upstreamCommit !== expected) {
    return { ...base, table: entry.id, verdict: null, why: `different code states: our run is on ${String(manifest.upstreamCommit).slice(0, 7)}, the table's candidate commit is ${String(expected).slice(0, 7)}` };
  }
  if (manifest.command !== entry.command || manifest.n !== entry.n) return { ...base, table: entry.id, verdict: null, why: 'not the published command or not the published n' };
  if (evidence.length) return { ...base, table: entry.id, verdict: null, why: `not a usable run: ${evidence.join('; ')}` };
  const malformed = [
    ...rawProblems(ours, entry.kind, entry.n).map((p) => `ours ${p}`),
    ...rawProblems(theirs, entry.kind, entry.n).map((p) => `upstream ${p}`),
    ...(ours && theirs?.args ? commandProblems(ours, expectedArgsFor({ map, entry, theirs }), entry.n, entry.kind).map((p) => `ours ${p}`) : []),
  ];
  if (malformed.length) return { ...base, table: entry.id, verdict: null, why: `malformed raw file: ${malformed.slice(0, 5).join('; ')}` };
  if (!sameSet(Object.keys(ours.results), Object.keys(theirs.results))) return { ...base, table: entry.id, verdict: null, why: `malformed raw file: scenarios ${JSON.stringify(Object.keys(ours.results))} here, ${JSON.stringify(Object.keys(theirs.results))} upstream` };
  if (entry.kind !== 'replay' && framesOf(ours) !== framesOf(theirs)) return { ...base, table: entry.id, verdict: null, why: 'malformed raw file: the frames counter is not on the same scenarios on both sides' };
  if (JSON.stringify(argsWithout(ours.args)) !== JSON.stringify(argsWithout(theirs.args))) {
    return { ...base, table: entry.id, verdict: null, why: 'the two raw files were run with different arguments' };
  }
  const a = summarise(ours, entry.kind);
  const b = summarise(theirs, entry.kind);
  const scenarios = [];
  const unresolved = [];
  for (const name of Object.keys(b)) {
    const o = a[name];
    const t = b[name];
    if (!o) {
      unresolved.push(`${name}: missing from our run`);
      continue;
    }
    const counted = Object.fromEntries(Object.keys(t.counted).map((k) => [k, { ours: o.counted[k], upstream: t.counted[k], same: o.counted[k] === t.counted[k] }]));
    for (const [k, v] of Object.entries(counted)) if (!v.same) unresolved.push(`${name}: ${k} ${v.ours}/${o.n} here, ${v.upstream}/${t.n} upstream`);
    const measured = {};
    for (const [k, v] of Object.entries(t.measured)) {
      if (v && typeof v === 'object') {
        measured[k] = {
          p50: { ours: o.measured[k].p50, upstream: v.p50, delta: delta(o.measured[k].p50, v.p50) },
          p95: { ours: o.measured[k].p95, upstream: v.p95, delta: delta(o.measured[k].p95, v.p95) },
        };
      } else measured[k] = { ours: o.measured[k], upstream: v, delta: delta(o.measured[k], v) };
    }
    scenarios.push({ scenario: name, n: { ours: o.n, upstream: t.n }, counted, measured });
  }
  for (const name of Object.keys(a)) if (!b[name]) unresolved.push(`${name}: not in upstream's run`);
  return {
    ...base,
    table: entry.id,
    upstreamMachine: theirs.machine,
    verdict: unresolved.length ? 'UNRESOLVED' : 'SAME',
    why: unresolved.length ? `counts differ (code state or operating system; a question for the maintainer): ${unresolved.join('; ')}` : "every counted value equals upstream's",
    scenarios,
  };
}

/** `readRaw(table)` returns upstream's raw file text for a table of the map, at the commit that added it. */
export function compareDirs(dirs, { map, readRaw }) {
  const out = [];
  for (const dir of dirs) {
    const manifests = readdirSync(dir).filter((x) => x.endsWith('.manifest.json')).sort();
    if (!manifests.length) throw new Error(`${dir}: no run manifests`);
    for (const f of manifests) {
      const manifest = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (typeof manifest.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.id) || f !== `${manifest.id}.manifest.json`) throw new Error(`${dir}/${f}: the manifest id does not name this file`);
      const bytes = readFileSync(join(dir, `${manifest.id}.json`));
      const ours = JSON.parse(bytes);
      const evidence = manifestProblems(manifest, bytes);
      const entry = map.tables.find((t) => t.id === manifest.id) ?? null;
      const theirs = entry ? JSON.parse(readRaw(entry)) : null;
      const result = compareRun({ map, entry, manifest, ours, theirs, evidence });
      if (result.label === "today's code" && !/^not a usable run/.test(result.why)) result.summary = summarise(ours, manifest.command.includes('--replay') ? 'replay' : 'speed');
      out.push(result);
    }
  }
  return out;
}

/** Upstream's raw file for a table, read at its publishing commit, refused unless that commit added it. */
export const rawReader = (clone, map) => (entry) => {
  const commit = map.publishingCommits[entry.publishedIn].commit;
  if (!addedIn(clone, commit, entry.raw)) throw new Error(`${entry.raw}: not added by ${commit.slice(0, 7)}; the map's publishing commit is wrong`);
  return upstreamFile(clone, commit, entry.raw);
};

function main(argv) {
  const dirs = argv.flatMap((a, i) => (a === '--runs' ? [argv[i + 1]] : []));
  if (!dirs.length) throw new Error('pass --runs <dir>');
  const map = JSON.parse(readFileSync(join(ROOT, 'research/freefall/tables.json'), 'utf8'));
  const u = argv.indexOf('--upstream');
  const clone = upstreamClone(u >= 0 ? argv[u + 1] : undefined);
  const results = compareDirs(dirs, { map, readRaw: rawReader(clone, map) });
  const i = argv.indexOf('--out');
  if (i >= 0) writeFileSync(argv[i + 1], `${JSON.stringify({ command: COMMAND, results }, null, 1)}\n`);
  for (const r of results) console.log(`${r.id} [${r.ourMachine}] ${r.verdict ?? 'no verdict'}: ${r.why}`);
  return results.some((r) => r.verdict === 'UNRESOLVED') ? 1 : 0;
}

// Exit 0: no UNRESOLVED table · 1: at least one UNRESOLVED · 2: the tool could not run (bad input, no clone).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 2;
  }
}
