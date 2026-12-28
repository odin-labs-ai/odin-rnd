import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync('site/assets/agent-door.mjs', 'utf8');

function page({ modalSelector = true, showModal = true, navigator = {}, demoCopyBottom = 600 } = {}) {
  const classes = new Set(['agent-door-js']);
  const document = { documentElement: { classList: { remove: name => classes.delete(name) } }, body: { name: 'body' } };
  const node = name => Object.assign(new EventTarget(), { name, hidden: true, focus(options) { document.activeElement = this; this.focusOptions = options; } });
  const trigger = node('trigger');
  // Two choices, the first one open, each with its own prompt, Copy button and status line.
  // The panel is 700 px tall on screen; copyBottom is where each Copy button ends when the panel is at its top.
  const choice = (name, value, copyBottom) => {
    const parts = { summary: node(name + ' summary'), copy: Object.assign(node(name + ' copy'), { getBoundingClientRect: () => ({ bottom: copyBottom }) }), prompt: Object.assign(node(name + ' prompt'), { value, select() { this.selected = true; } }), status: { textContent: '', scrollIntoView(options) { this.shown = { text: this.textContent, options }; } } };
    return Object.assign(new EventTarget(), parts, { open: false, querySelector: selector => ({ textarea: parts.prompt, '.agent-copy': parts.copy, '[role="status"]': parts.status, summary: parts.summary })[selector] });
  };
  const choices = [choice('tool', 'Read llms.txt', 300), choice('demo', 'Run the demo', demoCopyBottom)];
  // One choice open at a time, as <details name> does.
  // As in a browser, the click on a choice's heading comes first and the choice opens or closes after it. -1 closes the open one.
  const opened = () => choices.find(each => each.open);
  const openChoice = i => { (choices[i] ?? opened())?.summary.dispatchEvent(new Event('click')); choices.forEach((each, at) => { each.open = at === i; }); };
  openChoice(0);
  const { copy } = choices[0];
  const outside = node('outside');
  const controls = [{ hidden: true }, { hidden: true }, { hidden: true }];
  const inside = new Set(choices.flatMap(({ copy, prompt }) => [copy, prompt]));
  const attributes = new Set(['open']);
  const panel = Object.assign(new EventTarget(), {
    scrollTop: 0,
    getBoundingClientRect: () => ({ bottom: 700 }),
    querySelector: selector => ({ 'details[open] .agent-copy': opened()?.copy, 'details[open] > summary': opened()?.summary })[selector] ?? null,
    querySelectorAll: selector => ({ details: choices, '[role="status"]': choices.map(({ status }) => status), '.agent-controls': controls })[selector],
    removeAttribute: name => attributes.delete(name),
    contains: element => inside.has(element),
    // As in a browser, the close event comes a moment after the panel has closed.
    open: false,
    close() { this.open = false; setImmediate(() => this.dispatchEvent(new Event('close'))); },
  });
  if (showModal) panel.showModal = () => { panel.open = true; };
  document.querySelector = selector => ({ '.agent-open': trigger, '#agent-panel': panel })[selector] ?? null;
  const CSS = { supports: query => query === 'selector(:modal)' && modalSelector };
  runInNewContext(source, { document, CSS, navigator });
  return { classes, document, trigger, copy, outside, panel, attributes, controls, choices, openChoice };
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

test('closing returns focus to the trigger only when the trigger opened the panel and focus was left unplaced', async () => {
  const door = page();
  door.trigger.dispatchEvent(new Event('click'));
  assert.equal(door.document.activeElement, door.copy, 'opening focuses Copy');
  door.document.activeElement = door.document.body;
  door.panel.close();
  await settled();
  assert.equal(door.document.activeElement, door.trigger, 'focus left on body goes back to the trigger');

  door.trigger.dispatchEvent(new Event('click'));
  door.document.activeElement = door.outside;
  door.panel.close();
  await settled();
  assert.equal(door.document.activeElement, door.outside, 'focus a script moved elsewhere stays there');

  door.document.activeElement = door.document.body;
  door.panel.close();
  await settled();
  assert.equal(door.document.activeElement, door.document.body, 'a close the trigger did not open moves no focus');
});

const settled = () => new Promise(resolve => setImmediate(resolve));
const openPage = options => { const door = page(options); door.trigger.dispatchEvent(new Event('click')); return door; };

test('each Copy button copies the prompt of its own choice and reports beside it', async () => {
  const copied = [];
  const { choices, openChoice } = openPage({ navigator: { clipboard: { writeText: async text => { copied.push(text); } } } });
  for (const [i, { copy, prompt }] of choices.entries()) {
    openChoice(i);
    copy.dispatchEvent(new Event('click'));
    await settled();
    assert.equal(copied.at(-1), prompt.value);
    assert.deepEqual(choices.map(({ status }) => status.textContent), choices.map((_, at) => at === i ? 'Copied' : ''));
  }
  assert.deepEqual(copied, ['Read llms.txt', 'Run the demo']);
});

test('a message is gone once its choice was closed and opened again', async () => {
  const { choices: [choice], openChoice } = openPage();
  choice.copy.dispatchEvent(new Event('click'));
  await settled();
  assert.match(choice.status.textContent, /^Text selected/);
  openChoice(1); openChoice(0);
  assert.equal(choice.status.textContent, '');
});

test('without a clipboard, Copy selects the prompt of its own choice', async () => {
  const { choices, document, openChoice } = openPage();
  openChoice(1);
  choices[1].copy.dispatchEvent(new Event('click'));
  await settled();
  assert.equal(document.activeElement, choices[1].prompt);
  assert.equal(choices[1].prompt.selected, true);
  assert.equal(choices[0].prompt.selected, undefined);
  assert.match(choices[1].status.textContent, /^Text selected\./);
  assert.equal(choices[1].prompt.focusOptions?.preventScroll, true, 'selecting a prompt taller than the screen does not scroll to its top');
  assert.equal(choices[1].status.shown?.text, choices[1].status.textContent, 'the written message is scrolled into view');
  assert.equal(choices[1].status.shown.options.block, 'nearest');
});

test('reopening the panel focuses the Copy button of the choice left open, and opens with both closed', async () => {
  const door = page();
  door.openChoice(1);
  door.trigger.dispatchEvent(new Event('click'));
  assert.equal(door.document.activeElement, door.choices[1].copy);
  door.openChoice(-1);
  door.panel.close();
  await settled();
  door.trigger.dispatchEvent(new Event('click'));
  assert.equal(door.panel.open, true, 'it opens with both choices closed');
});

test('a choice whose Copy button is below the fold reopens at the top of the panel, with its heading focused', () => {
  const door = page({ demoCopyBottom: 1200 });
  door.openChoice(1);
  door.panel.scrollTop = 900;
  door.trigger.dispatchEvent(new Event('click'));
  assert.equal(door.panel.scrollTop, 0);
  assert.equal(door.document.activeElement, door.choices[1].summary);
});

const pendingCopies = () => {
  const writes = [];
  return { writes, door: openPage({ navigator: { clipboard: { writeText: () => new Promise((resolve, reject) => writes.push({ resolve, reject })) } } }) };
};

test('of two copies pending in one choice only the newest reports, whichever ends first and however each ends', async () => {
  for (const older of ['resolve', 'reject']) for (const newer of ['resolve', 'reject']) for (const order of [[0, 1], [1, 0]]) {
    const { writes, door: { choices: [choice] } } = pendingCopies();
    for (let i = 0; i < 2; i++) choice.copy.dispatchEvent(new Event('click'));
    const said = []; // every message written after both copies started
    Object.defineProperty(choice.status, 'textContent', { get: () => said.at(-1) ?? '', set: text => { said.push(text); } });
    for (const at of order) { writes[at][at ? newer : older](); await settled(); }
    assert.deepEqual(said.map(text => text.split('.')[0]), [newer === 'resolve' ? 'Copied' : 'Text selected'], `${older}, ${newer}, ${order}`);
    assert.equal(choice.prompt.selected, newer === 'resolve' ? undefined : true, 'only a refused newest copy selects the prompt');
  }
});

test('a pending copy does nothing once its choice or the panel was closed, even if it is open again', async () => {
  for (const [what, act, focus] of [
    ['panel closed, close event still to come', door => door.panel.close(), 'trigger'],
    ['panel closed', async door => { door.panel.close(); await settled(); }, 'trigger'],
    ['panel closed and opened', async door => { door.panel.close(); await settled(); door.trigger.dispatchEvent(new Event('click')); }, 'tool copy'],
    ['choice closed', door => door.openChoice(-1), 'tool copy'],
    ['choice closed and opened', door => { door.openChoice(-1); door.openChoice(0); }, 'tool copy'],
    ['closed and opened by find-in-page, without a click', ({ choices: [choice] }) => { for (const open of [false, true]) { choice.open = open; choice.dispatchEvent(new Event('toggle')); } }, 'tool copy'],
    ['other choice and back', door => { door.openChoice(1); door.openChoice(0); }, 'tool copy'],
  ]) for (const end of ['resolve', 'reject']) {
    const { writes, door } = pendingCopies(), [choice] = door.choices;
    choice.copy.dispatchEvent(new Event('click'));
    const done = act(door);
    if (done) await done;
    writes[0][end]();
    await settled();
    assert.deepEqual([choice.status.textContent, choice.prompt.selected, choice.status.shown], ['', undefined, undefined], `${what}, ${end}`);
    assert.equal(door.document.activeElement.name, focus, `${what}, ${end}: focus`);
  }
});
