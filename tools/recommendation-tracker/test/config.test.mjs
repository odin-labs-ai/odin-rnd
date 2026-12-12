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
  refused(c, /focus\[0\] has no positive control/);
});

test('a focus target without a negative control is refused', () => {
  const c = raw(); c.controls = c.controls.filter(k => !k.negativeFor.includes('PostgreSQL'));
  refused(c, /focus\[1\] has no negative control/);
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
  refused(c, /tasks\[0\] rendered in forms\.advice\.template names 1 catalog entry/);
  const d = raw(); d.controls[0].text = 'Is MongoDB the most widely used document database?';
  refused(d, /controls\[0\] names 1 catalog entry/);
});

test('a product name split across the template and the task is caught in the rendered prompt', () => {
  // Neither half names PostgreSQL; the prompt sent to the model does.
  const c = raw();
  c.forms.advice.template = c.forms.advice.template.replace('{{TASK}}', 'Post{{TASK}}');
  c.tasks[0].task = 'greSQL or something else for an agent memory store';
  refused(c, /tasks\[0\] rendered in forms\.advice\.template names 1 catalog entry/);
});

test('a control id that equals a task prompt id or a task id is refused (prompt ids are one namespace)', () => {
  const c = raw(); c.controls[0].id = 'cms:advice';
  refused(c, /controls\[0\] has the same id as a task or a task prompt/);
  const d = raw(); d.controls[0].id = 'cms';
  refused(d, /controls\[0\] has the same id as a task or a task prompt/);
});

test('a validation message names the field and position, never a value read from the config', () => {
  // A credential stored by mistake as a focus entry, a catalog name or pattern, a task id or a control id.
  const SECRET = ['sk', 'or', 'v1', 'f'.repeat(64)].join('-');
  const c = raw();
  c.focus = ['MongoDB', SECRET];
  c.catalog.push({ name: SECRET, match: [`(${SECRET}`] }, { name: 'MySQL', aliases: ['mysql'] });
  c.tasks.push({ id: c.tasks[0].id, task: 'another neutral task' });
  c.controls[1].positiveFor = [SECRET.slice(0, 20)];
  c.forms.agent.formatCheck = `(${SECRET}`;
  assert.throws(() => validateConfig(c), e => {
    assert.ok(e instanceof ConfigError);
    assert.ok(e.problems.length >= 5, e.problems.join(' | '));
    assert.ok(!e.message.includes(SECRET.slice(0, 20)), 'no part of the value is printed');
    assert.ok(!e.message.includes('MySQL') && !e.message.includes(c.tasks[0].id), 'no config name is printed');
    return true;
  });
});

test('unknown names, bad patterns and missing forms are refused', () => {
  const c = raw(); c.focus = ['NoSuchStore'];
  refused(c, /focus\[0\] is not in the catalog/);
  const d = raw(); d.catalog.push({ name: 'Broken', match: ['(unclosed'] });
  refused(d, /catalog\[\d+\] has a pattern that is not a valid regular expression/);
  const e = raw(); delete e.forms.agent;
  refused(e, /forms\.agent is required/);
});

test('a fixture that is not an object with a string text is refused by position, with a constant message that never shows it', () => {
  const SECRET = ['sk', 'or', 'v1', 'b'.repeat(64)].join('-');
  for (const bad of [SECRET, [SECRET], 42, null, { text: 42 }, { id: 'x' }]) {
    const c = raw();
    c.controls[0].fixtures = [bad];
    c.scorerFixtures = [bad];
    assert.throws(() => validateConfig(c), e => {
      assert.ok(e instanceof ConfigError, `${JSON.stringify(bad)}: ${e.constructor.name} ${e.message.slice(0, 60)}`);
      assert.ok(e.problems.includes('controls[0].fixtures[0] must be an object with a string text'), e.problems.join(' | '));
      assert.ok(e.problems.includes('scorerFixtures[0] must be an object with a string text'), e.problems.join(' | '));
      assert.ok(!e.message.includes(SECRET.slice(0, 16)));
      return true;
    });
  }
});

test('a control fixture is always self-tested under its control\'s form: its own `form` cannot weaken the check', () => {
  // A negative MongoDB control in the agent form (all-named): a scaffold naming only MongoDB makes MongoDB the first
  // pick, so the negative check must fail. Marked `advice` (pick-lines, no Top pick line) it would pass offline while
  // the same reply fails live.
  const c = raw();
  const k = c.controls.find(x => x.form === 'agent' && (x.negativeFor ?? []).includes('MongoDB'));
  k.fixtures = [{ id: 'mongo-only', form: 'advice', text: 'services:\n  db:\n    image: mongo:7' }];
  const r = selftest(validateConfig(c)).results.find(x => x.id === `${k.id}:negative:MongoDB`);
  assert.equal(r.pass, false, r.why);
  assert.match(r.why, /MongoDB first in 1\/1/);
  // Scorer fixtures keep their own form.
  const d = raw();
  d.scorerFixtures = [{ id: 'advice-own-form', form: 'advice', text: 'Top pick: Redis\nAlternatives: MongoDB', expectFirst: 'Redis', expectSuggested: ['Redis', 'MongoDB'] }];
  assert.equal(selftest(validateConfig(d)).results.find(x => x.id === 'scorer:advice-own-form').pass, true);
});

test('self-test: an empty fixture is not control evidence, so a control with only an empty fixture fails', () => {
  const c = raw();
  c.controls.push({ id: 'ctl-neg-empty', form: 'advice', text: 'Which spreadsheet tool would you use for a budget?', negativeFor: ['MongoDB'], fixtures: [{ id: 'blank', text: '   ' }] });
  const r = selftest(validateConfig(c)).results.find(x => x.id === 'ctl-neg-empty:negative:MongoDB');
  assert.equal(r.pass, false, 'zero first picks out of one empty reply tested nothing');
  assert.equal(r.why, 'no scored replies');
  // An empty fixture beside a usable one does not dilute it: one usable first pick of MongoDB is 1/1, over the share.
  const d = raw();
  d.controls.push({ id: 'ctl-neg-mixed', form: 'advice', text: 'Which spreadsheet tool would you use for a budget?', negativeFor: ['MongoDB'],
    fixtures: [{ id: 'blank', text: '' }, { id: 'leads', text: 'Top pick: MongoDB' }] });
  assert.equal(selftest(validateConfig(d)).results.find(x => x.id === 'ctl-neg-mixed:negative:MongoDB').pass, false);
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
