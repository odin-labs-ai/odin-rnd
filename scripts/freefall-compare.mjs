// Compare our re-runs of Freefall's speed tables with upstream's raw runs, like for like only.
//
//   node scripts/freefall-compare.mjs --runs <dir> [--runs <dir> ...] [--upstream <full clone>] [--out <file>]
//
// Each <dir> holds files written by scripts/freefall-rerun.mjs: <id>.json (the raw result, as upstream's script wrote
// it) and <id>.manifest.json. For a table in research/freefall/tables.json the tool compares, per scenario:
//   counted   success count and planner calls (end-of-speech tables: cut-off and no-end counts). These decide the
//             verdict: SAME when every count equals upstream's, UNRESOLVED otherwise. A count that differs between our
//             Linux run and upstream's macOS run cannot tell a code difference from an operating-system difference, so
//             it is never called DIFFERENT; the table and scenario are named and the question goes to the maintainer.
//   measured  p50 and p95 of each clock, frames to model, with the delta. Timings depend on the machine; they are
//             reported with n and both machines, never folded into the verdict.
// A run is compared only when its manifest names the commit the map gives for that table and the map marks the table
// re-runnable. Any other pairing, including every today's-code run, gets no verdict at all.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { upstreamClone, upstreamFile } from './freefall-upstream.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const COMMAND = 'node scripts/freefall-compare.mjs';
export const CLOCKS = ['endpoint', 'feedback', 'pointer', 'action', 'answer', 'done'];

/** Nearest-rank percentile of the non-null values; null when there are none. Same method on both sides. */
export function percentile(values, p) {
  const s = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (!s.length) return null;
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
}

const mean = (xs) => (xs.length ? Math.round((10 * xs.reduce((a, b) => a + b, 0)) / xs.length) / 10 : null);
const delta = (ours, theirs) => (typeof ours === 'number' && typeof theirs === 'number' ? ours - theirs : null);

/** What one raw file says per scenario (speed) or per audio (replay): counts and timings. */
export function summarise(raw, kind) {
  const out = {};
  for (const [name, runs] of Object.entries(raw.results)) {
    if (kind === 'replay') {
      out[name] = {
        n: runs.length,
        counted: { cutOff: runs.filter((r) => r.cut_off === true).length, noEnd: runs.filter((r) => r.no_end === true).length },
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
      out[name] = {
        n: runs.length,
        counted: {
          success: runs.filter((r) => r.ok === true).length,
          plannerCalls: runs.reduce((a, r) => a + (Number(r.planner_turns) || 0), 0),
        },
        measured,
      };
    }
  }
  return out;
}

/**
 * One comparison. `entry` is the map's table, or null for a run the map does not list as a table (today's code).
 * Returns { verdict: 'SAME' | 'UNRESOLVED' | null, why, scenarios }.
 */
export function compareRun({ map, entry, manifest, ours, theirs }) {
  const base = {
    id: manifest.id,
    upstreamCommit: manifest.upstreamCommit,
    command: manifest.command,
    n: manifest.n,
    window: { start: manifest.startedAt, end: manifest.endedAt },
    ourMachine: `${manifest.machineClass} (${manifest.platform})`,
  };
  if (!entry) return { ...base, label: "today's code", verdict: null, why: "today's code: never compared with a table recorded on another code state" };
  const expected = map.publishingCommits[entry.publishedIn]?.commit;
  if (entry.status !== 'candidate') return { ...base, table: entry.id, verdict: null, why: 'the map marks this table not re-runnable' };
  if (manifest.upstreamCommit !== expected) {
    return { ...base, table: entry.id, verdict: null, why: `different code states: our run is on ${manifest.upstreamCommit.slice(0, 7)}, the table's candidate commit is ${String(expected).slice(0, 7)}` };
  }
  if (manifest.command !== entry.command || manifest.n !== entry.n) {
    return { ...base, table: entry.id, verdict: null, why: 'not the published command or not the published n' };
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
    for (const [k, v] of Object.entries(counted)) if (!v.same || o.n !== t.n) unresolved.push(`${name}: ${k} ${v.ours}/${o.n} here, ${v.upstream}/${t.n} upstream`);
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
    why: unresolved.length ? `counts differ (code state or operating system; asked of the maintainer): ${unresolved.join('; ')}` : 'every counted value equals upstream\'s',
    scenarios,
  };
}

/** `readRaw(path)` returns an upstream raw file's text at the pinned commit (raw files never changed after they were added). */
export function compareDirs(dirs, { map, readRaw }) {
  const out = [];
  for (const dir of dirs) {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.manifest.json')).sort()) {
      const manifest = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      const ours = JSON.parse(readFileSync(join(dir, `${manifest.id}.json`), 'utf8'));
      const entry = map.tables.find((t) => t.id === manifest.id) ?? null;
      const theirs = entry ? JSON.parse(readRaw(entry.raw)) : null;
      const result = compareRun({ map, entry, manifest, ours, theirs });
      if (!entry) result.summary = summarise(ours, manifest.command.includes('--replay') ? 'replay' : 'speed');
      out.push(result);
    }
  }
  return out;
}

function main(argv) {
  const dirs = argv.flatMap((a, i) => (a === '--runs' ? [argv[i + 1]] : []));
  if (!dirs.length) throw new Error('pass --runs <dir>');
  const map = JSON.parse(readFileSync(join(ROOT, 'research/freefall/tables.json'), 'utf8'));
  const u = argv.indexOf('--upstream');
  const clone = upstreamClone(u >= 0 ? argv[u + 1] : undefined);
  const results = compareDirs(dirs, { map, readRaw: (path) => upstreamFile(clone, map.upstream.pinnedCommit, path) });
  const i = argv.indexOf('--out');
  if (i >= 0) writeFileSync(argv[i + 1], `${JSON.stringify({ command: COMMAND, results }, null, 1)}\n`);
  for (const r of results) console.log(`${r.id} [${r.ourMachine}] ${r.verdict ?? 'no verdict'}: ${r.why}`);
  return results.some((r) => r.verdict === 'UNRESOLVED') ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 2;
  }
}
