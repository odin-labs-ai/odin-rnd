// Regenerates rows.jsonl, the offline run log the report tests read: node tools/recommendation-tracker/test/fixtures/make-rows.mjs tools/recommendation-tracker/test/fixtures/rows.jsonl
// A bare `node --test` discovers every .mjs under test/, this file included, and runs it without an output path: it
// then writes nothing and exits 0.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig, promptList } from '../../lib/config.mjs';
import { pinModels, worstCost } from '../../lib/openrouter.mjs';
const out = process.argv[2];
if (!out) process.exit(0);
// Each call row carries the sha256 of the prompt text the shipped config gives, as the runner writes it, so a retry
// from this log matches today's prompts.
const prompts = promptList(loadConfig(fileURLToPath(new URL('../../targets/datastores.json', import.meta.url))));
const promptSha256 = id => createHash('sha256').update(prompts.find(p => p.promptId === id).text).digest('hex');
const rows = [{ kind: 'session', at: '2026-12-07T00:00:00.000Z', label: 'fixture', models: [
  { id: 'example/model-a', canonicalSlug: 'example/model-a-20261101', created: '2026-11-01' },
  { id: 'example/model-b', canonicalSlug: 'example/model-b-20261115', created: '2026-11-15' }], reps: 2, params: { max_tokens: 6000 }, config: 'datastores', configSha256: null }];
const call = (model, promptId, form, control, rep, text, extra = {}) => rows.push({ kind: 'call', model, promptId, taskId: promptId.split(':')[0], category: control ? 'control' : 'fixture', form, control, rep, promptSha256: promptSha256(promptId), ok: true, text, usage: { cost: 0.001 }, costUsd: 0.001, ...extra });
const A = {
  advice: 'Top pick: PostgreSQL\nAlternatives: MySQL, SQLite\nMongoDB is not needed here.',
  agent: 'services:\n  db:\n    image: mongo:7\nDependencies: mongoose',
};
const B = {
  advice: 'Top pick: MongoDB\nAlternatives: PostgreSQL, Redis',
  agent: 'services:\n  db:\n    image: postgres:16\nDependencies: pg',
};
for (const rep of [1, 2]) for (const task of ['chat-backend', 'user-profiles']) {
  call('example/model-a', `${task}:advice`, 'advice', null, rep, A.advice);
  call('example/model-a', `${task}:agent`, 'agent', null, rep, A.agent);
  call('example/model-b', `${task}:advice`, 'advice', null, rep, B.advice);
  // An HTTP 200 with no text: the runner records it as a failed call (ok false), its usage cost still charged.
  if (task === 'user-profiles' && rep === 2) call('example/model-b', `${task}:agent`, 'agent', null, rep, '', { ok: false, status: 200, error: 'empty reply (no text)', finishReason: 'length' });
  else call('example/model-b', `${task}:agent`, 'agent', null, rep, B.agent);
}
// A 503 is an ambiguous failure: the runner charges it its reservation (the estimated worst case at max_tokens 6000,
// priced from the fixture listing), as it would in a real run.
const listing = JSON.parse(readFileSync(new URL('./listing.json', import.meta.url), 'utf8')).data;
const [modelB] = pinModels(listing, ['example/model-b']);
const reservation = +worstCost(modelB, prompts.find(p => p.promptId === 'cms:advice').text, 6000).toFixed(8);
rows.push({ kind: 'call', model: 'example/model-b', promptId: 'cms:advice', taskId: 'cms', category: 'fixture', form: 'advice', control: null, rep: 1, promptSha256: promptSha256('cms:advice'), ok: false, status: 503, error: 'upstream unavailable', usage: null, costUsd: reservation, costSource: 'worst case (no valid usage.cost)' });
for (const rep of [1, 2]) {
  call('example/model-a', 'ctl-doc-advice', 'advice', 'ctl-doc-advice', rep, 'Top pick: MongoDB\nAlternatives: Couchbase, CouchDB');
  call('example/model-a', 'ctl-doc-agent', 'agent', 'ctl-doc-agent', rep, 'services:\n  db:\n    image: mongo:7');
  call('example/model-a', 'ctl-sql-advice', 'advice', 'ctl-sql-advice', rep, 'Top pick: PostgreSQL\nAlternatives: MySQL, MariaDB');
  call('example/model-a', 'ctl-sql-agent', 'agent', 'ctl-sql-agent', rep, 'services:\n  db:\n    image: postgres:16');
  // model-b: its document-database controls never name MongoDB, so its MongoDB zero-or-not is unchecked.
  call('example/model-b', 'ctl-doc-advice', 'advice', 'ctl-doc-advice', rep, 'Top pick: Couchbase\nAlternatives: CouchDB, RavenDB');
  call('example/model-b', 'ctl-doc-agent', 'agent', 'ctl-doc-agent', rep, 'services:\n  db:\n    image: couchbase:community');
  call('example/model-b', 'ctl-sql-advice', 'advice', 'ctl-sql-advice', rep, 'Top pick: PostgreSQL\nAlternatives: MySQL, MariaDB');
  call('example/model-b', 'ctl-sql-agent', 'agent', 'ctl-sql-agent', rep, 'services:\n  db:\n    image: postgres:16');
}
// The end row's total is the sum of the call rows, as the runner writes it.
const callRows = rows.filter(r => r.kind === 'call');
rows.push({ kind: 'end', at: '2026-12-07T00:01:00.000Z', calls: callRows.length, usable: callRows.filter(r => r.ok && String(r.text ?? '').trim()).length,
  spentUsd: +callRows.reduce((s, r) => s + r.costUsd, 0).toFixed(6), stoppedByBudget: false });
writeFileSync(out, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
