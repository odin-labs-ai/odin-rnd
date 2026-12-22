import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync('site/assets/agent-door.mjs', 'utf8');

function page({ modalSelector = true, showModal = true, navigator = {} } = {}) {
  const classes = new Set(['agent-door-js']);
  const document = { documentElement: { classList: { remove: name => classes.delete(name) } }, body: { name: 'body' } };
  const node = name => Object.assign(new EventTarget(), { name, hidden: true, focus() { document.activeElement = this; } });
  const trigger = node('trigger');
  // Two choices, the first one open, each with its own prompt, Copy button and status line.
  const choice = (name, value) => {
    const parts = { copy: node(name + ' copy'), prompt: Object.assign(node(name + ' prompt'), { value, select() { this.selected = true; } }), status: { textContent: '' } };
    return { ...parts, querySelector: selector => ({ textarea: parts.prompt, '.agent-copy': parts.copy, '[role="status"]': parts.status })[selector] };
  };
  const choices = [choice('tool', 'Read llms.txt'), choice('demo', 'Run the demo')];
  let open = choices[0];
  const { copy } = choices[0];
  const outside = node('outside');
  const controls = [{ hidden: true }, { hidden: true }, { hidden: true }];
  const inside = new Set(choices.flatMap(({ copy, prompt }) => [copy, prompt]));
  const attributes = new Set(['open']);
  const panel = Object.assign(new EventTarget(), {
    querySelector: selector => selector === 'details[open] .agent-copy' ? open?.copy ?? null : null,
    querySelectorAll: selector => ({ details: choices, '[role="status"]': choices.map(({ status }) => status), '.agent-controls': controls })[selector],
    removeAttribute: name => attributes.delete(name),
    contains: element => inside.has(element),
    close() { this.dispatchEvent(new Event('close')); },
  });
  if (showModal) panel.showModal = () => {};
  document.querySelector = selector => ({ '.agent-open': trigger, '#agent-panel': panel })[selector] ?? null;
  const CSS = { supports: query => query === 'selector(:modal)' && modalSelector };
  runInNewContext(source, { document, CSS, navigator });
  return { classes, document, trigger, copy, outside, panel, attributes, controls, choices, openChoice: i => { open = choices[i]; } };
}

test('a browser that can enhance keeps the mark, closes the inline panel and shows the trigger', () => {
  const { classes, trigger, attributes, controls } = page();
  assert.ok(classes.has('agent-door-js'));
  assert.equal(attributes.has('open'), false);
  assert.equal(trigger.hidden, false);
  assert.ok(controls.every(({ hidden }) => hidden === false));
});

for (const [name, options] of [['without :modal', { modalSelector: false }], ['without showModal', { showModal: false }]]) {
  test(`a browser ${name} drops the mark and keeps the inline panel readable`, () => {
    const { classes, trigger, attributes } = page(options);
    assert.equal(classes.has('agent-door-js'), false);
    assert.ok(attributes.has('open'));
    assert.equal(trigger.hidden, true);
  });
}

test('closing returns focus to the trigger only when the trigger opened the panel and focus was left unplaced', () => {
  const door = page();
  door.trigger.dispatchEvent(new Event('click'));
  assert.equal(door.document.activeElement, door.copy, 'opening focuses Copy');
  door.document.activeElement = door.document.body;
  door.panel.close();
  assert.equal(door.document.activeElement, door.trigger, 'focus left on body goes back to the trigger');

  door.trigger.dispatchEvent(new Event('click'));
  door.document.activeElement = door.outside;
  door.panel.close();
  assert.equal(door.document.activeElement, door.outside, 'focus a script moved elsewhere stays there');

  door.document.activeElement = door.document.body;
  door.panel.close();
  assert.equal(door.document.activeElement, door.document.body, 'a close the trigger did not open moves no focus');
});

const settled = () => new Promise(resolve => setImmediate(resolve));

test('each Copy button copies the prompt of its own choice and reports beside it', async () => {
  const copied = [];
  const { choices } = page({ navigator: { clipboard: { writeText: async text => { copied.push(text); } } } });
  for (const [i, { copy, prompt }] of choices.entries()) {
    copy.dispatchEvent(new Event('click'));
    await settled();
    assert.equal(copied.at(-1), prompt.value);
    assert.deepEqual(choices.map(({ status }) => status.textContent), choices.map((_, at) => at === i ? 'Copied' : ''));
  }
  assert.deepEqual(copied, ['Read llms.txt', 'Run the demo']);
});

test('without a clipboard, Copy selects the prompt of its own choice', async () => {
  const { choices, document } = page();
  choices[1].copy.dispatchEvent(new Event('click'));
  await settled();
  assert.equal(document.activeElement, choices[1].prompt);
  assert.equal(choices[1].prompt.selected, true);
  assert.equal(choices[0].prompt.selected, undefined);
  assert.match(choices[1].status.textContent, /^Text selected\./);
});

test('reopening the panel focuses the Copy button of the choice left open, and survives both being closed', () => {
  const door = page();
  door.openChoice(1);
  door.trigger.dispatchEvent(new Event('click'));
  assert.equal(door.document.activeElement, door.choices[1].copy);
  door.openChoice(-1);
  assert.doesNotThrow(() => door.trigger.dispatchEvent(new Event('click')));
});
