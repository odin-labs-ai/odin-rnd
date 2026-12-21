// Search and vector search on an agent-memory workload: validates the DRAFT pre-registration,
// experiments/search-vector-memory/preregistration.json, and the conditions under which it may freeze. Same pattern as
// document-store-prereg.mjs: the authored text lives in the record; every fact about committed files is recomputed
// from disk and must equal what the record states. The design rules that make the comparison fair are checked here
// rather than trusted: the same vectors and dimension for every arm (no arm may carry its own), one advocate per arm,
// per-scenario verdicts with no overall winner, at least three counted runs for the noise band, command and window on
// every number, and a host named only generically.
//   node scripts/search-vector-memory-prereg.mjs --check   validate; print the record's sha256
//   node scripts/search-vector-memory-prereg.mjs --write   re-derive files (the sha256 of each committed input)
//   node scripts/search-vector-memory-prereg.mjs --pin     only once frozen: pin the record in preregistration.sha256
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { copies } from './ledger-publish.mjs';

export const SLUG = 'search-vector-memory';
const D = `experiments/${SLUG}`;
export const recordPath = `${D}/preregistration.json`;
export const pinPath = `${D}/preregistration.sha256`;
export const designPath = `${D}/DESIGN.md`;
export const freezeNotesPath = `${D}/FREEZE-NOTES.md`;
export const siteDir = `site/data/${SLUG}`;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export const ARMS = ['elasticsearch', 'opensearch', 'mongodb-atlas-local', 'pgvector-exact', 'pgvector-hnsw'];
export const SCENARIOS = ['S1', 'S2', 'S3', 'S4', 'S5'];
export const HOST = 'a dedicated cloud host used by nothing else';
// The verdict vocabulary each scenario may use: a comparison (S1, S2) can name a leader; a conformance check (S3-S5)
// can only say whether each arm or pair conforms. Neither kind can be scored across scenarios.
const COMPARE = ['leads:<arm>', 'no-leader', 'invalid'];
const CONFORM = ['conforms', 'does-not-conform', 'invalid'];
export const VOCABULARY = { S1: COMPARE, S2: COMPARE, S3: CONFORM, S4: CONFORM, S5: CONFORM };
// Vector settings live once, at workload.vectors. An arm that names any of these would be loading its own vectors.
const PER_ARM_FORBIDDEN = ['dimension', 'dims', 'vectors', 'metric', 'elementType', 'embedding', 'model'];

const str = v => typeof v === 'string' && v.trim().length > 0;
const obj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const day = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

export const required = {
  schemaVersion: v => v === 1,
  kind: v => v === 'odin-rnd.preregistration',
  'experiment.slug': v => v === SLUG, 'experiment.title': str, 'experiment.summary': str, 'experiment.note': str,
  'experiment.idRule': str, 'experiment.authoredOn': day, 'experiment.status': v => v === 'draft' || v === 'pre-registered',
  'experiment.statusText': str,
  'freeze.status': v => v === 'draft' || v === 'frozen', 'freeze.rule': str, 'freeze.toFreeze': v => Array.isArray(v) && v.every(str),
  question: str, 'design.file': v => v === designPath, 'design.statement': str,
  'workload.records': str, 'workload.tenants': str, 'workload.queries': str, 'workload.groundTruth': str,
  'workload.scales': v => Array.isArray(v) && v.length > 0 && v.every(s => str(s.name) && Number.isInteger(s.records) && s.records > 0),
  'workload.vectors.sameForEveryArm': v => v === true,
  'workload.vectors.dimension': v => Number.isInteger(v) && v > 0,
  'workload.vectors.elementType': v => v === 'float32',
  'workload.vectors.metric': str, 'workload.vectors.source': str,
  arms: v => Array.isArray(v) && v.every(a => obj(a) && str(a.id) && str(a.engine) && str(a.design) && str(a.advocate)),
  'resources.engine': str, 'resources.client': str, 'resources.order': str,
  'host.statement': v => v === HOST, 'host.checks': str,
  scenarios: v => Array.isArray(v) && v.every(s => obj(s) && str(s.id) && str(s.name) && str(s.procedure) && str(s.gate) && str(s.primary) && str(s.reported) && Array.isArray(s.verdicts) && s.verdicts.length > 0),
  'runs.countedRunsPerCell': v => Number.isInteger(v) && v >= 3, 'runs.warmup': str, 'runs.armOrder': str,
  'noiseBand.minRuns': v => Number.isInteger(v) && v >= 3, 'noiseBand.rule': str,
  'verdicts.rule': v => str(v) && /no overall winner/i.test(v), 'verdicts.invalid': str, 'verdicts.publication': str,
  'reporting.numberFields': v => Array.isArray(v) && ['command', 'windowStartUtc', 'windowEndUtc', 'n'].every(f => v.includes(f)),
  'reporting.rule': str,
  'reviews.rule': str, 'reviews.freezeNotes': v => v === freezeNotesPath,
  'relation.followUpTo': v => Array.isArray(v) && v.length > 0 && v.every(r => /^EXP \d{3}$/.test(r.id) && str(r.record) && str(r.why)),
  limits: v => Array.isArray(v) && v.length > 0 && v.every(str),
  files: obj,
  sources: v => Array.isArray(v) && v.length > 0 && v.every(s => str(s.id) && str(s.claim) && str(s.url) && s.url.startsWith('https://') && day(s.accessed)),
};

export const get = (record, path) => path.split('.').reduce((v, k) => (v === undefined || v === null ? undefined : v[k]), record);

/** Every key anywhere in the record, with its path. */
function* keys(value, path = '') {
  if (Array.isArray(value)) { for (const [i, v] of value.entries()) yield* keys(v, `${path}[${i}]`); return; }
  if (!obj(value)) return;
  for (const [k, v] of Object.entries(value)) { yield [k, `${path}${path ? '.' : ''}${k}`]; yield* keys(v, `${path}${path ? '.' : ''}${k}`); }
}

/** Every string value anywhere in the record, with its path. */
function* strings(value, path = '') {
  if (typeof value === 'string') { yield [value, path]; return; }
  if (Array.isArray(value)) { for (const [i, v] of value.entries()) yield* strings(v, `${path}[${i}]`); return; }
  if (obj(value)) for (const [k, v] of Object.entries(value)) yield* strings(v, `${path}${path ? '.' : ''}${k}`);
}

// Public text names no machine. A source URL is the only place a host name may appear (it is the citation); an
// IPv4 address may appear nowhere. This is a tripwire for the shapes a machine name takes, not a list of names.
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const FQDN = /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|cloud|internal|local|lan)\b/i;

/** The files the record pins: the design, and once they exist, the reviews and the freeze notes. */
export const pinnedPaths = (record, root = '.') =>
  [designPath, freezeNotesPath, ...record.arms.map(a => a.advocate)].filter(p => existsSync(`${root}/${p}`));

export function derive(record, root = '.') {
  return Object.fromEntries(pinnedPaths(record, root).map(p => [p, sha256(readFileSync(`${root}/${p}`))]));
}

export const serialise = record => JSON.stringify(record, null, 2) + '\n';

export function validate(record, root = '.', { ledger = copies } = {}) {
  for (const [path, ok] of Object.entries(required)) assert.ok(ok(get(record, path)), `preregistration field ${path}`);

  // The arms: exactly the five, one advocate each, and no arm with vector settings of its own.
  assert.deepEqual(record.arms.map(a => a.id), ARMS, 'arms: exactly the five arms, in order');
  const advocates = record.arms.map(a => a.advocate);
  assert.equal(new Set(advocates).size, advocates.length, 'reviews: one advocate per arm, never one review for two arms');
  for (const a of record.arms) {
    assert.equal(a.advocate, `${D}/reviews/${a.id}-advocate.md`, `arm ${a.id}: its advocate review path`);
    for (const k of PER_ARM_FORBIDDEN) assert.ok(!(k in a), `arm ${a.id} sets its own ${k}: every arm loads the same vectors (workload.vectors)`);
  }

  // The scenarios: exactly S1..S5, each with its gate and a per-scenario verdict vocabulary; no overall winner.
  assert.deepEqual(record.scenarios.map(s => s.id), SCENARIOS, 'scenarios: exactly S1..S5, in order');
  for (const s of record.scenarios) assert.deepEqual(s.verdicts, VOCABULARY[s.id], `scenario ${s.id}: its verdicts are not in the vocabulary for its kind`);
  for (const [k, path] of keys(record)) assert.ok(!/overall|winner|composite|totalScore/i.test(k), `${path}: no overall winner and no combined score`);
  assert.ok(record.scenarios.find(s => s.id === 'S2').gate.includes('pgvector-exact'), 'S2: the exact arm calibrates the ground truth');
  assert.match(record.scenarios.find(s => s.id === 'S5').canonicalForm ?? '', /float32/, 'S5: the canonical form fixes the vector bytes');

  // Public text: no machine names, no addresses.
  for (const [text, path] of strings(record)) {
    assert.ok(!IPV4.test(text), `${path}: an IP address in public text`);
    if (!/^sources\[\d+\]\.url$/.test(path)) assert.ok(!FQDN.test(text), `${path}: a host name in public text (only a source URL may carry one)`);
  }

  // The files the record pins equal the disk.
  assert.deepEqual(record.files, derive(record, root), 'files: pinned sha256 differ from disk');

  const listed = ledger.some(c => c.record.startsWith(`${D}/`) || c.site.startsWith(`${siteDir}/`));
  if (record.freeze.status === 'draft') {
    // A draft is not a pre-registration: no number, no pin, no site copy, no ledger row, no not-before.
    assert.equal(record.experiment.status, 'draft', 'a draft record says draft');
    assert.ok(!/pre-registered/i.test(record.experiment.statusText), 'a draft record must not call itself pre-registered');
    assert.equal(record.experiment.id, null, 'a draft holds no experiment number');
    assert.ok(record.freeze.toFreeze.length > 0, 'a draft lists what it still has to freeze');
    assert.equal(record.notBefore, null, 'a draft has no not-before');
    assert.ok(!existsSync(`${root}/${pinPath}`), 'a draft has no preregistration.sha256');
    assert.ok(!existsSync(`${root}/${siteDir}`), 'a draft has no copy under site/data/, so the ledger cannot list it');
    assert.ok(!listed, 'a draft is not in ledger-publish.mjs copies');
  } else {
    assert.equal(record.experiment.status, 'pre-registered', 'a frozen record says pre-registered');
    assert.match(record.experiment.id ?? '', /^EXP \d{3}$/, 'a frozen record carries its experiment number');
    assert.equal(record.freeze.toFreeze.length, 0, 'a frozen record has no TO-FREEZE item');
    assert.ok(str(record.notBefore), 'a frozen record states its not-before');
    for (const p of [freezeNotesPath, ...advocates]) assert.ok(p in record.files, `a frozen record pins ${p}`);
  }

  // Bind the object to the committed bytes: an in-memory change to any field is refused.
  const bytes = readFileSync(`${root}/${recordPath}`);
  assert.equal(serialise(record), bytes.toString('utf8'), 'record differs from the committed preregistration.json');
  const hash = sha256(bytes);
  if (record.freeze.status === 'frozen') assert.equal(readFileSync(`${root}/${pinPath}`, 'utf8'), `${hash}  ${recordPath}\n`, 'preregistration.sha256 does not pin this record');
  return hash;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  if (mode === '--write') {
    record.files = derive(record);
    writeFileSync(recordPath, serialise(record));
  }
  if (mode === '--pin') {
    assert.equal(record.freeze.status, 'frozen', 'only a frozen record is pinned');
    writeFileSync(pinPath, `${sha256(readFileSync(recordPath))}  ${recordPath}\n`);
  }
  console.log(validate(JSON.parse(readFileSync(recordPath, 'utf8'))));
}
