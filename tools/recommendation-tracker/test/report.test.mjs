// node --test tools/recommendation-tracker/test/
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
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
    { kind: 'call', model: 'm', promptId: 't:advice', form: 'advice', control: null, ok: true, text: 'Top pick: PostgreSQL', score: { first: 'MongoDB', suggested: ['MongoDB'], named: ['MongoDB'] } }];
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
  assert.equal(rec.log.spentUsd, 0.04);
  assert.deepEqual(rec.models[0].share.agent, [['MongoDB', 4]]);
  assert.equal(JSON.parse(JSON.stringify(rec)).models.length, 2);
});

test('the Markdown report prints a Wilson-CI row per model and target, and the label', () => {
  const md = markdown(record(log, cfg));
  assert.match(md, /\| example\/model-a \| 2026-11-01 \| 0\/4 0\.0% \[0\.0%, 49\.0%\] \| 4\/4 100\.0% \[51\.0%, 100\.0%\] \| \+100\.0 pt \|/);
  assert.match(md, /-100\.0 pt \(not separated\)/);
  assert.match(md, /positive control failed: a zero here means nothing/);
  assert.match(md, /Every number above: indicative, not a result/);
});
