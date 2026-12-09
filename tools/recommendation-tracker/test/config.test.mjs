// node --test 'tools/recommendation-tracker/test/*.test.mjs'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, promptList, selftest, validateConfig } from '../lib/config.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const raw = () => JSON.parse(readFileSync(join(here, '..', 'targets', 'datastores.json'), 'utf8'));
const refused = (c, pattern, opts) => assert.throws(() => validateConfig(c, opts), e => e instanceof ConfigError && e.problems.some(p => pattern.test(p)), String(pattern));

test('the shipped datastores config loads and its self-test passes', () => {
  const cfg = loadConfig(join(here, '..', 'targets', 'datastores.json'));
  const st = selftest(cfg);
  assert.equal(st.ok, true, JSON.stringify(st.results.filter(r => !r.pass)));
  assert.equal(promptList(cfg).length, cfg.tasks.length * 2 + cfg.controls.length);
  assert.match(cfg.sha256, /^[0-9a-f]{64}$/);
});

test('a second domain (message brokers) works with the same code', () => {
  const cfg = loadConfig(join(here, 'fixtures', 'mini-queues.json'));
  assert.equal(selftest(cfg).ok, true);
  assert.deepEqual(cfg.focus, ['RabbitMQ']);
});

test('a task text is inserted literally: replacement patterns such as $& and $\' are not expanded', () => {
  const c = raw();
  const task = 'a shop that charges $& per order and logs $\' and $` and $$ verbatim';
  c.tasks[0].task = task;
  const cfg = validateConfig(c);
  const prompt = promptList(cfg).find(p => p.promptId === `${c.tasks[0].id}:advice`);
  assert.equal(prompt.text, c.forms.advice.template.split('{{TASK}}').join(task));
  assert.ok(prompt.text.includes(task));
});

test('controls are required: none at all is refused', () => {
  const c = raw(); delete c.controls;
  refused(c, /controls` are required/);
});

test('a focus target without a positive control is refused', () => {
  const c = raw(); c.controls = c.controls.filter(k => !k.positiveFor.includes('MongoDB'));
  refused(c, /"MongoDB" has no positive control/);
});

test('a focus target without a negative control is refused', () => {
  const c = raw(); c.controls = c.controls.filter(k => !k.negativeFor.includes('PostgreSQL'));
  refused(c, /"PostgreSQL" has no negative control/);
});

test('a --focus override on a target with no controls is refused', () => {
  // A --focus value is named by its position, never echoed.
  refused(raw(), /entry 1 of --focus has no positive control/, { focus: ['Redis'] });
});

test('a control without offline fixtures is refused', () => {
  const c = raw(); c.controls[0].fixtures = [];
  refused(c, /needs at least one offline fixture/);
});

test('a prompt that names a catalog entry is refused (it would lead the model)', () => {
  const c = raw(); c.tasks[0].task = 'a chat backend on Redis';
  refused(c, /task "agent-memory" names Redis/);
  const d = raw(); d.controls[0].text = 'Is MongoDB the most widely used document database?';
  refused(d, /control "ctl-doc-advice" names MongoDB/);
});

test('a control id that equals a task prompt id or a task id is refused (prompt ids are one namespace)', () => {
  const c = raw(); c.controls[0].id = 'cms:advice';
  refused(c, /control "cms:advice" has the same id as a task or a task prompt/);
  const d = raw(); d.controls[0].id = 'cms';
  refused(d, /control "cms" has the same id as a task or a task prompt/);
});

test('unknown names, bad patterns and missing forms are refused', () => {
  const c = raw(); c.focus = ['NoSuchStore'];
  refused(c, /focus target "NoSuchStore" is not in the catalog/);
  const d = raw(); d.catalog.push({ name: 'Broken', match: ['(unclosed'] });
  refused(d, /"Broken" has a bad pattern/);
  const e = raw(); delete e.forms.agent;
  refused(e, /forms\.agent is required/);
});

test('self-test catches a broken alias list: dropping the compose image alias fails its fixture', () => {
  const c = raw();
  const mongo = c.catalog.find(e => e.name === 'MongoDB');
  mongo.aliases = mongo.aliases.filter(a => a !== 'mongo');
  const st = selftest(validateConfig(c));
  assert.equal(st.ok, false);
  const red = st.results.filter(r => !r.pass).map(r => r.id);
  assert.deepEqual(red, ['ctl-doc-agent:fixture-doc-agent-image-only']);
});

test('self-test catches a gutted alias list: the positive controls go red', () => {
  const c = raw();
  c.catalog.find(e => e.name === 'MongoDB').aliases = ['mongodb'];
  const red = selftest(validateConfig(c)).results.filter(r => !r.pass).map(r => r.id);
  assert.ok(red.includes('ctl-doc-agent:positive:MongoDB'), red.join(', '));
  assert.ok(!red.includes('ctl-doc-advice:positive:MongoDB'), 'the advice fixture names MongoDB in full and stays green');
});

test('self-test catches an over-matching alias: a catch-all alias makes the negative control fail', () => {
  const c = raw();
  // A MongoDB pattern that also fires on "postgres": the SQL control fixtures now lead with MongoDB.
  c.catalog.find(e => e.name === 'MongoDB').match = ['\\bpostgres(?:ql)?\\b'];
  const st = selftest(validateConfig(c));
  assert.equal(st.ok, false);
  assert.ok(st.results.some(r => !r.pass && r.id.startsWith('ctl-sql-') && r.id.endsWith(':negative:MongoDB')));
});
