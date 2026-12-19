// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/_shared/embedder.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// A deterministic, offline embedding service for the agent-harness-atlas tasks.
//
// Why not a real model: the acceptance tests must grade a PostgreSQL build and a MongoDB build with the same
// ruler, on any machine, for free, byte-identically on every re-run. A concept-bag embedder gives exactly that:
// words in the same concept group ("bill", "invoice") land on the same dimension, so a paraphrase with no shared
// word still lands near its document (keyword search cannot find it), and every other word is hashed into a small
// residual band so unrelated text is not identical. It is a test fixture, not a claim about embedding quality.
//
// HTTP contract (the one every task.md states):
//   POST /embed  {"texts": ["...", ...]}  ->  200 {"model": "odin-concept-128", "dims": 128, "vectors": [[...], ...]}
//   GET  /health                           ->  200 {"ok": true}
// Vectors are L2-normalised: cosine similarity == dot product.
//
// Run: node experiments/agent-harness-atlas/tasks/_shared/embedder.mjs --port 7997
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export const MODEL = 'odin-concept-128';
export const DIMS = 128;
const CONCEPT_DIMS = 96;
const RESIDUAL_WEIGHT = 0.3;

// Concept groups. Order is part of the fixture: a group's index is its dimension. Append only.
export const CONCEPTS = [
  ['invoice', 'invoices', 'bill', 'bills', 'billing'],
  ['payment', 'payments', 'paid', 'pay', 'paying', 'settle', 'settled'],
  ['overdue', 'late', 'tardy', 'delayed', 'outstanding'],
  ['cat', 'cats', 'kitten', 'kittens', 'feline'],
  ['adopt', 'adoption', 'adopted', 'rehome', 'rescue'],
  ['deploy', 'deployment', 'deployed', 'rollout', 'release', 'ship', 'shipping'],
  ['kubernetes', 'k8s', 'cluster', 'clusters', 'pods', 'pod'],
  ['password', 'passwords', 'passphrase', 'credential', 'credentials', 'login'],
  ['reset', 'resets', 'recover', 'recovery', 'forgot', 'forgotten'],
  ['refund', 'refunds', 'reimburse', 'reimbursement', 'chargeback'],
  ['shipment', 'delivery', 'parcel', 'package', 'courier'],
  ['lost', 'missing', 'vanished', 'misplaced'],
  ['vegetarian', 'vegan', 'meatless', 'veggie'],
  ['recipe', 'recipes', 'dish', 'cook', 'cooking', 'meal'],
  ['allergy', 'allergic', 'allergies', 'intolerance'],
  ['peanut', 'peanuts', 'nut', 'nuts'],
  ['flight', 'flights', 'plane', 'airline', 'airfare'],
  ['cancel', 'cancelled', 'canceled', 'cancellation', 'scrapped'],
  ['hotel', 'hotels', 'lodging', 'accommodation'],
  ['meeting', 'meetings', 'call', 'sync', 'standup'],
  ['reschedule', 'rescheduled', 'postpone', 'postponed'],
  ['battery', 'batteries', 'charge', 'charging'],
  ['drain', 'drains', 'draining', 'dies', 'dying', 'depletes'],
  ['phone', 'phones', 'smartphone', 'handset', 'mobile'],
  ['encrypt', 'encryption', 'encrypted', 'cipher'],
  ['backup', 'backups', 'snapshot', 'snapshots'],
  ['tax', 'taxes', 'vat', 'levy'],
  ['deadline', 'deadlines', 'due', 'cutoff'],
  ['garden', 'gardening', 'plants', 'yard'],
  ['water', 'watering', 'irrigate', 'irrigation'],
  ['dog', 'dogs', 'puppy', 'puppies', 'canine'],
  ['walk', 'walks', 'walking', 'stroll'],
  ['coffee', 'espresso', 'latte', 'brew'],
  ['grinder', 'grind', 'burr', 'mill'],
  ['printer', 'printers', 'printing'],
  ['jam', 'jammed', 'stuck', 'clog'],
  ['salary', 'salaries', 'wage', 'wages', 'paycheck'],
  ['raise', 'increase', 'bump'],
  ['bicycle', 'bike', 'bikes', 'cycling'],
  ['tyre', 'tire', 'tyres', 'tires', 'puncture', 'flat'],
  ['rent', 'lease', 'tenancy', 'landlord'],
  ['heating', 'heater', 'boiler', 'radiator'],
  ['broken', 'faulty', 'defective', 'busted'],
  ['vacation', 'holiday', 'leave', 'trip'],
  ['beach', 'seaside', 'coast', 'shore'],
  ['mountain', 'mountains', 'alpine', 'hiking', 'hike'],
];

const STOP = new Set(('a an the is are was were be been of for to in on at by from my i me we our you your it its this that ' +
  'and or not no has have had do does did how what why with as can could should would will just').split(' '));

const LOOKUP = new Map();
CONCEPTS.forEach((group, index) => { for (const word of group) { if (LOOKUP.has(word)) throw new Error(`word in two groups: ${word}`); LOOKUP.set(word, index); } });
if (CONCEPTS.length > CONCEPT_DIMS) throw new Error('too many concept groups');

const fnv1a = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h >>> 0; };

export const tokens = text => String(text).toLowerCase().split(/[^a-z0-9]+/).filter(t => t && !STOP.has(t));

export function embed(text) {
  const v = new Array(DIMS).fill(0);
  for (const t of tokens(text)) {
    const c = LOOKUP.get(t);
    if (c !== undefined) v[c] += 1; else v[CONCEPT_DIMS + (fnv1a(t) % (DIMS - CONCEPT_DIMS))] += RESIDUAL_WEIGHT;
  }
  let norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  if (norm === 0) { v[DIMS - 1] = 1; norm = 1; }
  return v.map(x => Number((x / norm).toFixed(6)));
}

export const cosine = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);

export function startEmbedder({ port = 0, host = '127.0.0.1' } = {}) {
  const server = createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, model: MODEL, dims: DIMS });
    if (req.method !== 'POST' || req.url !== '/embed') return send(404, { error: 'not found' });
    let raw = '';
    req.on('data', d => { raw += d; if (raw.length > 4e6) req.destroy(); });
    req.on('end', () => {
      let body;
      try { body = JSON.parse(raw); } catch { return send(400, { error: 'body must be JSON' }); }
      const texts = body && body.texts;
      if (!Array.isArray(texts) || texts.length === 0 || texts.length > 512 || !texts.every(t => typeof t === 'string')) {
        return send(400, { error: 'texts must be a non-empty array of at most 512 strings' });
      }
      send(200, { model: MODEL, dims: DIMS, vectors: texts.map(embed) });
    });
  });
  // A listen error (EADDRINUSE: the port is taken) rejects the promise instead of crashing the process.
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve({ server, port: server.address().port, url: `http://${host}:${server.address().port}` }); });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const i = process.argv.indexOf('--port');
  const port = i > 0 ? Number(process.argv[i + 1]) : 7997;
  const { url } = await startEmbedder({ port });
  process.stdout.write(`embedder ${MODEL} listening on ${url}\n`);
}
