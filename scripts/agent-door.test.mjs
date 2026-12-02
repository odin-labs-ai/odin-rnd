import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync('site/assets/agent-door.mjs', 'utf8');

function page({ modalSelector = true, showModal = true } = {}) {
  const classes = new Set(['agent-door-js']);
  const document = { documentElement: { classList: { remove: name => classes.delete(name) } }, body: { name: 'body' } };
  const node = name => Object.assign(new EventTarget(), { name, hidden: true, focus() { document.activeElement = this; } });
  const trigger = node('trigger');
  const copy = node('copy');
  const outside = node('outside');
  const prompt = Object.assign(node('prompt'), { value: 'Read llms.txt', select() {} });
  const status = { textContent: '' };
  const controls = { hidden: true };
  const inside = new Set([copy, prompt]);
  const attributes = new Set(['open']);
  const panel = Object.assign(new EventTarget(), {
    querySelector: selector => ({ textarea: prompt, '.agent-copy': copy, '[role="status"]': status, '.agent-controls': controls })[selector],
    removeAttribute: name => attributes.delete(name),
    contains: element => inside.has(element),
    close() { this.dispatchEvent(new Event('close')); },
  });
  if (showModal) panel.showModal = () => {};
  document.querySelector = selector => ({ '.agent-open': trigger, '#agent-panel': panel })[selector] ?? null;
  const CSS = { supports: query => query === 'selector(:modal)' && modalSelector };
  runInNewContext(source, { document, CSS, navigator: {} });
  return { classes, document, trigger, copy, outside, panel, attributes, controls };
}

test('a browser that can enhance keeps the mark, closes the inline panel and shows the trigger', () => {
  const { classes, trigger, attributes, controls } = page();
  assert.ok(classes.has('agent-door-js'));
  assert.equal(attributes.has('open'), false);
  assert.equal(trigger.hidden, false);
  assert.equal(controls.hidden, false);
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
