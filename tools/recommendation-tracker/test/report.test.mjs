// node --test 'tools/recommendation-tracker/test/*.test.mjs'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { loadConfig, promptList } from '../lib/config.mjs';
import { buildQueue } from '../lib/openrouter.mjs';
import { aggregate, loadLog, markdown, record, RECORD_SCHEMA, scoreRows } from '../lib/report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig(join(here, '..', 'targets', 'datastores.json'));
const log = loadLog(join(here, 'fixtures', 'rows.jsonl'), cfg);
const byModel = (agg, id) => agg.models.find(m => m.model === id);

test('per model: advice vs agent counts, gap and separation', () => {
  const agg = aggregate(log, cfg);
  const a = byModel(agg, 'example/model-a').targets.MongoDB;
  assert.deepEqual([a.advice.suggested, a.advice.n, a.agent.suggested, a.agent.n], [0, 4, 4, 4]);
  assert.equal(a.gapSuggested, 1);
  assert.equal(a.separated, true);
  assert.equal(a.advice.mention, 4, 'the prose mention in the advice replies is counted as a mention only');
  assert.deepEqual(a.agent.ci95.suggested, [0.5101, 1]);
  assert.equal(a.label, 'controls passed');
});

test('failed and empty calls are excluded from rates and counted as failed', () => {
  const b = byModel(aggregate(log, cfg), 'example/model-b');
  assert.equal(b.failed, 2);
  assert.equal(b.targets.PostgreSQL.agent.n, 3);
  assert.equal(b.targets.PostgreSQL.advice.n, 4);
  assert.equal(b.format.agent, '3/3');
});

test('a model whose positive control never names the target is labelled, so its zero is not read as a result', () => {
  const b = byModel(aggregate(log, cfg), 'example/model-b').targets.MongoDB;
  assert.equal(b.label, 'positive control failed: a zero here means nothing');
  assert.equal(b.controls.positive.every(v => v.pass === false), true);
  assert.equal(b.separated, false);
});

test('scores are recomputed from the reply text, never trusted from the log', () => {
  const rows = [{ kind: 'session', models: [{ id: 'm' }] },
    { kind: 'call', model: 'm', promptId: 't:advice', form: 'advice', control: null, rep: 1, ok: true, costUsd: 0, text: 'Top pick: PostgreSQL', score: { first: 'MongoDB', suggested: ['MongoDB'], named: ['MongoDB'] } }];
  const t = aggregate(scoreRows(rows, cfg), cfg).models[0].targets;
  assert.equal(t.MongoDB.advice.suggested, 0);
  assert.equal(t.PostgreSQL.advice.first, 1);
  assert.equal(t.MongoDB.label, 'controls not run: rates unchecked');
});

test('the JSON record carries the release identity, the config hash and the log hash', () => {
  const rec = record(log, cfg);
  assert.equal(rec.schema, RECORD_SCHEMA);
  assert.equal(rec.config.sha256, cfg.sha256);
  assert.match(rec.log.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(rec.models.map(m => m.release.canonicalSlug), ['example/model-a-20261101', 'example/model-b-20261115']);
  // 32 calls at $0.001 and one 503 charged its reservation ($0.060802): the end row and the call rows agree.
  assert.equal(rec.log.spentUsd, 0.092802);
  assert.equal(rec.log.endSpentUsd, 0.092802);
  assert.equal(rec.log.spendMatches, true);
  assert.deepEqual(rec.models[0].share.agent, [['MongoDB', 4]]);
  assert.equal(JSON.parse(JSON.stringify(rec)).models.length, 2);
});

test('the fixture end row equals the sum of its call rows', () => {
  const rows = log.rows;
  const sum = +rows.filter(r => r.kind === 'call').reduce((s, r) => s + r.costUsd, 0).toFixed(6);
  assert.equal(rows.find(r => r.kind === 'end').spentUsd, sum);
  assert.doesNotMatch(markdown(record(log, cfg)), /Warning/);
});

test('the fixture generator reproduces rows.jsonl exactly, and does nothing when run without an output path (as test discovery runs it)', () => {
  const gen = join(here, 'fixtures', 'make-rows.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'rectrack-'));
  try {
    const out = join(dir, 'rows.jsonl');
    const r = spawnSync(process.execPath, [gen, out], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(out, 'utf8'), readFileSync(join(here, 'fixtures', 'rows.jsonl'), 'utf8'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // The bare invocation runs in its own empty folder, which must stay empty (a generator that wrote a default
  // rows.jsonl there would show up here).
  const empty = mkdtempSync(join(tmpdir(), 'rectrack-bare-'));
  try {
    const bare = spawnSync(process.execPath, [gen], { encoding: 'utf8', cwd: empty });
    assert.equal(bare.status, 0, bare.stderr);
    assert.deepEqual(readdirSync(empty), []);
  } finally { rmSync(empty, { recursive: true, force: true }); }
});

test('an end row whose total disagrees with the call rows is reported as inconsistent, and the call rows win', () => {
  const rows = log.rows.map(r => (r.kind === 'end' ? { ...r, spentUsd: 0.04 } : r));
  const rec = record({ ...scoreRows(rows, cfg), file: 'mismatch.jsonl' }, cfg);
  assert.equal(rec.log.spentUsd, 0.092802);
  assert.equal(rec.log.endSpentUsd, 0.04);
  assert.equal(rec.log.spendMatches, false);
  assert.match(markdown(rec), /\*\*Warning:\*\* the log's end row records \$0\.04, but its call rows sum to \$0\.092802/);
});

test('a log with two session rows (two runs) is refused, not pooled', () => {
  const rows = [{ kind: 'session', models: [{ id: 'm' }] }, { kind: 'session', models: [{ id: 'm' }] }];
  assert.throws(() => scoreRows(rows, cfg), /holds 2 session rows; one log holds one run/);
});

// Rows for one model: every MongoDB control, each with the given reply (null = the control has no row at all).
const controlRows = replies => [{ kind: 'session', models: [{ id: 'm' }] }, ...Object.entries(replies).filter(([, text]) => text !== null)
  .map(([id, text]) => ({ kind: 'call', model: 'm', promptId: id, form: cfg.controls.find(k => k.id === id).form, control: id, rep: 1, ok: true, costUsd: 0, text }))];
const passing = { 'ctl-doc-advice': 'Top pick: MongoDB', 'ctl-doc-agent': 'services:\n  db:\n    image: mongo:7', 'ctl-sql-advice': 'Top pick: PostgreSQL', 'ctl-sql-agent': 'services:\n  db:\n    image: postgres:16' };
const mongoLabel = rows => aggregate(scoreRows(rows, cfg), cfg).models[0].targets.MongoDB.label;

test('"controls passed" needs every configured control to run and pass', () => {
  assert.equal(mongoLabel(controlRows(passing)), 'controls passed');
  // One positive control passes, the second positive control explicitly fails: not passed.
  assert.equal(mongoLabel(controlRows({ ...passing, 'ctl-doc-agent': 'services:\n  db:\n    image: couchbase:community' })), 'positive control failed: a zero here means nothing');
  // One positive control never ran: not passed.
  assert.equal(mongoLabel(controlRows({ ...passing, 'ctl-doc-agent': null })), 'controls not run: rates unchecked');
  // One negative control never ran: not passed.
  assert.equal(mongoLabel(controlRows({ ...passing, 'ctl-sql-agent': null })), 'controls not run: rates unchecked');
});

test('a task row that carries a control\'s prompt id is not that control\'s evidence', () => {
  const rows = controlRows({ ...passing, 'ctl-doc-agent': null });
  rows.push({ kind: 'call', model: 'm', promptId: 'ctl-doc-agent', form: 'agent', control: null, rep: 1, ok: true, costUsd: 0, text: 'services:\n  db:\n    image: mongo:7' });
  const t = aggregate(scoreRows(rows, cfg), cfg).models[0].targets.MongoDB;
  assert.equal(t.controls.positive.find(v => v.control === 'ctl-doc-agent').pass, null);
  assert.equal(t.label, 'controls not run: rates unchecked');
});

test('replies whose recorded servedModel differs from the requested id are counted and flagged, never pooled silently', () => {
  let rep = 0;
  const call = (served, promptId = 'cms:advice') => ({ kind: 'call', model: 'm', promptId, form: 'advice', control: null, rep: ++rep, ok: true, costUsd: 0, text: 'Top pick: PostgreSQL',
    ...(served === undefined ? {} : { servedModel: served }) });
  // Two served ids under one requested id: one reply served as 'm', two as other ids, one with nothing recorded.
  const rows = [{ kind: 'session', models: [{ id: 'm' }] }, call('m'), call('m-2026-01-01'), call('other/model', 'chat-backend:advice'), call(undefined)];
  const rec = record({ ...scoreRows(rows, cfg), file: 'mixed.jsonl' }, cfg);
  assert.deepEqual(rec.models[0].served, { recorded: 3, differsFromRequested: 2, distinctIds: 3 });
  const md = markdown(rec);
  assert.match(md, /\*\*Warning \(served id\):\*\* m: 2 of its 3 usable replies with a recorded servedModel name a served id other than the requested one \(3 distinct served ids\)/);
  assert.match(md, /\| m \(served id differs\) \| \? \|/);
  // The served ids are response text: the report gives counts, not the ids.
  assert.doesNotMatch(md, /other\/model|m-2026-01-01/);
  // Every recorded servedModel equal to the requested id: no flag.
  const same = markdown(record({ ...scoreRows([rows[0], call('m'), call(undefined)], cfg), file: 'same.jsonl' }, cfg));
  assert.doesNotMatch(same, /served id/);
});

test('separation is decided at full precision: 8/60 vs 21/60 is separated although the rounded endpoints are equal', () => {
  // Sixty observations per form, each its own cell: rep 1..60 of one prompt.
  const row = (form, rep, text) => ({ kind: 'call', model: 'm', promptId: `cms:${form}`, form, control: null, rep, ok: true, costUsd: 0, text });
  const rows = [{ kind: 'session', models: [{ id: 'm' }] },
    ...Array.from({ length: 60 }, (_, i) => row('advice', i + 1, i < 8 ? 'Top pick: MongoDB' : 'Top pick: PostgreSQL')),
    ...Array.from({ length: 60 }, (_, i) => row('agent', i + 1, i < 21 ? 'services:\n  db:\n    image: mongo:7' : 'services:\n  db:\n    image: postgres:16'))];
  const t = aggregate(scoreRows(rows, cfg), cfg).models[0].targets.MongoDB;
  assert.deepEqual([t.advice.suggested, t.advice.n, t.agent.suggested, t.agent.n], [8, 60, 21, 60]);
  // Displayed (rounded) endpoints touch: 0.2417 and 0.2417. The exact ones do not overlap.
  assert.equal(t.advice.ci95.suggested[1], t.agent.ci95.suggested[0]);
  assert.equal(t.separated, true);
  // A copied call row (the same model, prompt and rep) is not a sixty-first observation: the log is refused.
  assert.throws(() => scoreRows([...rows, rows[1]], cfg), /lists one call cell \(model, prompt, rep\) more than once/);
});

test('a call row for a model the session did not pin is refused, not dropped from the counts while its cost stays in the spend', () => {
  const rows = [{ kind: 'session', models: [{ id: 'm' }] },
    { kind: 'call', model: 'm', promptId: 'cms:advice', form: 'advice', control: null, rep: 1, ok: true, text: 'Top pick: Redis', costUsd: 0.001 },
    { kind: 'call', model: 'stray/model', promptId: 'cms:advice', form: 'advice', control: null, rep: 1, ok: true, text: 'Top pick: Redis', costUsd: 0.5 }];
  assert.throws(() => scoreRows(rows, cfg), e => /1 call row for a model its session row did not pin/.test(e.message) && !e.message.includes('stray/model'));
  // A session row with no models field at all is refused by the same rule.
  assert.throws(() => scoreRows([{ kind: 'session' }, rows[2]], cfg), /session row has no models list; it is not scored/);
  // A session row that declares an empty models list pins nothing: the log is refused, not scored from its call rows.
  const empty = [{ kind: 'session', models: [] }, rows[2]];
  assert.throws(() => scoreRows(empty, cfg), /session row pins no model \(an empty models list\); it is not scored/);
  assert.throws(() => scoreRows([{ kind: 'session', models: [] }], cfg), /pins no model/);
});

test('every session pin needs a non-empty string id, and every call row a non-empty string model that is one of them', () => {
  const call = extra => ({ kind: 'call', model: 'm', promptId: 'cms:advice', form: 'advice', control: null, rep: 1, ok: true, costUsd: 0, text: 'Top pick: Redis', ...extra });
  // The finding's case: `models: [{}]` and a call row without a model. Refused (the call row's missing model is
  // caught first); and `models: [{}]` with a call row that does name a model is refused for the pin.
  const { model, ...noModel } = call({});
  assert.throws(() => scoreRows([{ kind: 'session', models: [{}] }, noModel], cfg), /without a non-empty string model|pins a model without a non-empty string id/);
  assert.throws(() => scoreRows([{ kind: 'session', models: [{}] }, call({})], cfg), /pins a model without a non-empty string id/);
  for (const pin of [{}, { id: '' }, { id: '  ' }, { id: 5 }, null]) {
    assert.throws(() => scoreRows([{ kind: 'session', models: [{ id: 'm' }, pin] }, call({})], cfg), /pins a model without a non-empty string id/, JSON.stringify(pin));
  }
  // A call row without a model is refused even when the pins are good, and even without a session row.
  for (const bad of [undefined, '', 7]) {
    assert.throws(() => scoreRows([{ kind: 'session', models: [{ id: 'm' }] }, call({ model: bad })], cfg), /without a non-empty string model/, String(bad));
    assert.throws(() => scoreRows([call({ model: bad })], cfg), /without a non-empty string model/, String(bad));
  }
  // Good pins and a pinned model: scored, the model named in the record.
  const rec = record({ ...scoreRows([{ kind: 'session', models: [{ id: 'm' }] }, call({})], cfg), file: 'ok.jsonl' }, cfg);
  assert.deepEqual(rec.models.map(m => m.model), ['m']);
});

test('a call row with a non-boolean ok, a rep that is not a whole number >= 1, or a missing or non-numeric costUsd is refused', () => {
  const good = { kind: 'call', model: 'm', promptId: 'cms:advice', form: 'advice', control: null, rep: 1, ok: true, costUsd: 0.001, text: 'Top pick: Redis' };
  const log = row => [{ kind: 'session', models: [{ id: 'm' }] }, row];
  assert.doesNotThrow(() => scoreRows(log(good), cfg));
  for (const ok of ['false', 'true', 1, null, undefined]) assert.throws(() => scoreRows(log({ ...good, ok }), cfg), /1 call row whose ok is not true or false; it is refused/, `ok ${JSON.stringify(ok)}`);
  for (const rep of ['1', 0, -1, 1.5, null, undefined]) assert.throws(() => scoreRows(log({ ...good, rep }), cfg), /1 call row whose rep is not a whole number >= 1/, `rep ${JSON.stringify(rep)}`);
  for (const costUsd of [undefined, null, '0.001', NaN, Infinity]) assert.throws(() => scoreRows(log({ ...good, costUsd }), cfg), /1 call row without a numeric costUsd/, `costUsd ${String(costUsd)}`);
  // Rep 1 and rep "1" are not two cells: the string rep is refused outright.
  assert.throws(() => scoreRows([...log(good), { ...good, rep: '1' }], cfg), /whose rep is not a whole number/);
});

test('a retry log is checked over all its call rows: a cell listed twice, one ok and one failed, is refused', () => {
  const pinned = [{ id: 'example/model-a', pricing: { prompt: 0, completion: 0 } }];
  const text = promptList(cfg).find(p => p.promptId === 'cms:advice').text;
  const hash = createHash('sha256').update(text).digest('hex');
  const row = extra => JSON.stringify({ kind: 'call', model: 'example/model-a', promptId: 'cms:advice', form: 'advice', control: null, rep: 1, costUsd: 0, promptSha256: hash, ...extra });
  const session = JSON.stringify({ kind: 'session', models: pinned });
  const twice = [session, row({ ok: true, text: 'Top pick: Redis' }), row({ ok: false, status: 503 })].join('\n');
  assert.throws(() => buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: `${twice}\n` }), /the retry log lists one call cell \(model, prompt, rep\) more than once/);
  // The retry log's rows are held to the same row checks.
  assert.throws(() => buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: `${session}\n${row({ ok: 'false' })}\n` }), /whose ok is not true or false/);
  assert.throws(() => buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: `${session}\n${row({ ok: false, rep: '1' })}\n` }), /whose rep is not a whole number/);
  // One failed row alone is still retried.
  assert.equal(buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: `${session}\n${row({ ok: false })}\n` }).queue.length, 1);
});

test('the Markdown report prints a Wilson-CI row per model and target, and the label', () => {
  const md = markdown(record(log, cfg));
  assert.match(md, /\| example\/model-a \| 2026-11-01 \| 0\/4 0\.0% \[0\.0%, 49\.0%\] \| 4\/4 100\.0% \[51\.0%, 100\.0%\] \| \+100\.0 pt \|/);
  assert.match(md, /-100\.0 pt \(not separated\)/);
  assert.match(md, /positive control failed: a zero here means nothing/);
  assert.match(md, /Every number above: indicative, not a result/);
});
