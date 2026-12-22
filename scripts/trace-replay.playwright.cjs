// With a built site served and Playwright installed, run
// NODE_PATH="$(npm root -g)" node --test scripts/trace-replay.playwright.cjs
// RND_CHROMIUM may name a Chromium executable, RND_SHOTS a folder for screenshots.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');

const url = new URL('projects/agent-trace-replay/', process.env.RND_PREVIEW_URL || 'http://127.0.0.1:4173/odin-rnd/').href;

for (const [name, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone size', { width: 390, height: 844 }]]) {
  test(`${name}: a long file opens, stays in the tab and works from the keyboard`, async t => {
    const { CANARY, writeSynthetic } = require('./trace-synthetic.mjs');
    const folder = mkdtempSync(join(tmpdir(), 'trace-browser-')), file = join(folder, 'long.jsonl');
    const browser = await chromium.launch({ executablePath: process.env.RND_CHROMIUM || undefined });
    t.after(async () => { await browser.close(); rmSync(folder, { recursive: true, force: true }); });
    const { lines, failureLine } = writeSynthetic(file, 20);
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
    const page = await context.newPage();
    const requests = [], errors = [];
    context.on('request', r => requests.push({ url: r.url(), method: r.method(), body: r.postData() ?? '' }));
    page.on('pageerror', e => errors.push(e.message));
    const shot = async part => process.env.RND_SHOTS && page.screenshot({ path: join(process.env.RND_SHOTS, `${viewport.width}-${part}.png`) });
    const position = text => page.waitForFunction(t => document.getElementById('trace-position').textContent === t, text);
    const active = () => page.evaluate(() => document.activeElement.id);
    await page.goto(url);
    await page.waitForLoadState('networkidle');

    // Cancel, from the keyboard, while the file is being read.
    await page.evaluate(() => new MutationObserver((_, seen) => {
      const cancel = document.getElementById('trace-cancel');
      if (document.getElementById('trace-progress').hidden || !/^[1-9]/.test(document.getElementById('trace-progress-text').textContent)) return;
      seen.disconnect(); cancel.focus(); cancel.click();
    }).observe(document.getElementById('trace-progress'), { attributes: true, childList: true, subtree: true }));
    await page.setInputFiles('#trace-file', file);
    await page.waitForFunction(() => /cancelled/.test(document.getElementById('trace-status').textContent));
    assert.equal(await page.isVisible('#trace-workbench'), false);
    assert.equal(await active(), 'trace-file');
    assert.equal(page.workers().length, 0);

    const before = requests.length;
    await page.setInputFiles('#trace-file', file);
    await position(`Event 1 of ${lines} matching events`);
    assert.equal(page.workers().length, 1, 'the file is read in a worker');
    await page.focus('#trace-events');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('End');
    await position(`Event ${lines} of ${lines} matching events`);
    assert.equal(await active(), 'trace-events');
    // The label of a far row comes back from the worker a moment later.
    await page.waitForFunction(id => document.getElementById('trace-events').getAttribute('aria-activedescendant') === id, `trace-row-${lines - 1}`);
    const list = await page.evaluate(() => {
      const box = document.getElementById('trace-events'), row = document.getElementById(box.getAttribute('aria-activedescendant'));
      const a = box.getBoundingClientRect(), b = row.getBoundingClientRect();
      return { drawn: box.querySelectorAll('[role=option]').length, selected: row.getAttribute('aria-selected'), inView: b.top >= a.top - 1 && b.bottom <= a.bottom + 1, rowHeight: b.height };
    });
    assert.ok(list.drawn < 60, `${list.drawn} rows drawn`);
    assert.deepEqual([list.selected, list.inView, list.rowHeight], ['true', true, 60]);
    await page.selectOption('#trace-kind', 'tool call');
    await page.waitForFunction(() => document.getElementById('trace-detail').textContent.startsWith('tool call'));
    await page.fill('#trace-search', CANARY);
    await position('No matching events');
    await page.click('#trace-failure');
    await page.waitForFunction(line => document.getElementById('trace-detail').textContent.includes(`source line ${line}`), failureLine);
    assert.match(await page.textContent('#trace-detail'), /explicit failure/);
    assert.equal(await active(), 'trace-position');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no sideways scrolling');
    await shot('failure');

    // Opening and searching the file asks the server for nothing but the viewer's own scripts.
    for (const r of requests.slice(before)) assert.ok(r.url.startsWith('blob:') || /\/assets\/trace-(worker|parser)\.mjs$/.test(r.url), r.url);

    // The browser itself refuses a request from the page and from the worker that holds the file.
    const refused = target => target.evaluate(address => fetch(address).then(() => 'sent', () => 'refused'), url + '?probe');
    assert.equal(await refused(page), 'refused');
    assert.equal(await refused(page.workers()[0]), 'refused');
    await page.click('#trace-clear');
    assert.equal(page.workers().length, 0);
    await shot('cleared');

    assert.deepEqual(errors, []);
    const origin = new URL(url).origin;
    for (const r of requests) {
      assert.equal(r.method, 'GET', r.url);
      assert.ok(r.url.startsWith(origin + '/') || r.url.startsWith('blob:' + origin + '/'), r.url);
      assert.equal(r.body, '');
      assert.ok(!decodeURIComponent(r.url).includes(CANARY));
    }
  });
}

// The deviceScaleFactor option only scales the picture; the switch gives the page a real
// dense screen, where the browser limits the height of one element. 390 by 844 window.
for (const density of [1, 2, 3, 3.5]) {
  test(`${density}x screen: every event of a file at the event limit can be reached and seen`, async t => {
    const { MAX_EVENTS } = await import('../site/assets/trace-parser.mjs');
    const folder = mkdtempSync(join(tmpdir(), 'trace-dense-')), file = join(folder, 'limit.jsonl');
    const browser = await chromium.launch({ executablePath: process.env.RND_CHROMIUM || undefined, args: [`--force-device-scale-factor=${density}`, '--window-size=390,844'] });
    t.after(async () => { await browser.close(); rmSync(folder, { recursive: true, force: true }); });
    const failure = MAX_EVENTS - 20, line = content => JSON.stringify({ type: 'user', message: { content } });
    writeFileSync(file, Array.from({ length: MAX_EVENTS }, (_, i) => line(i + 1 === failure ? [{ type: 'tool_result', content: 'Planted failure', is_error: true }] : 'event ' + (i + 1))).join('\n'));
    const page = await (await browser.newContext({ viewport: null })).newPage();
    await page.goto(url);
    assert.equal(await page.evaluate(() => devicePixelRatio), density);
    await page.setInputFiles('#trace-file', file);
    // Waits until the wanted row is drawn inside the list, then checks the rows around it.
    const shows = async (event, selected) => {
      await page.waitForFunction(([id, selected]) => {
        const box = document.getElementById('trace-events'), row = document.getElementById(id);
        if (!row || (row.getAttribute('aria-selected') === 'true') !== selected) return false;
        const a = box.getBoundingClientRect(), b = row.getBoundingClientRect();
        return b.top >= a.top - 1 && b.bottom <= a.bottom + 1;
      }, ['trace-row-' + (event - 1), selected], { timeout: 15000 });
      const list = await page.evaluate(() => {
        const box = document.getElementById('trace-events'), a = box.getBoundingClientRect();
        const near = [...box.querySelectorAll('[role=option]')].map(r => [Number(r.getAttribute('aria-posinset')), r.getBoundingClientRect()]).filter(([, r]) => r.bottom > a.top && r.top < a.bottom);
        // What a reader sees at the middle of the list, not only what the page asked for.
        const hit = document.elementFromPoint(a.left + 30, a.top + a.height / 2)?.closest('[role=option]');
        return { near: near.map(([n, r]) => [n, r.top]), hit: Number(hit?.getAttribute('aria-posinset')) };
      });
      assert.ok(list.near.length >= 4, `${list.near.length} rows in view`);
      assert.ok(list.near.some(([n]) => n === list.hit), `row ${list.hit} is drawn in the middle`);
      list.near.slice(1).forEach(([n, top], i) => {
        assert.equal(n, list.near[i][0] + 1);
        assert.ok(Math.abs(top - list.near[i][1] - 60) < 0.5, `rows ${n - 1} and ${n} are ${top - list.near[i][1]} px apart`);
      });
    };
    const position = event => page.waitForFunction(t => document.getElementById('trace-position').textContent === t, `Event ${event} of ${MAX_EVENTS} matching events`);
    const scrollTo = part => page.evaluate(part => { const box = document.getElementById('trace-events'); box.scrollTop = part * (box.scrollHeight - box.clientHeight); }, part);
    await position(1);
    await page.locator('#trace-events').scrollIntoViewIfNeeded();
    await shows(1, true);
    await page.focus('#trace-events');
    await page.keyboard.press('End');
    await position(MAX_EVENTS);
    await shows(MAX_EVENTS, true);
    for (let i = 1; i <= 6; i++) { await page.keyboard.press('ArrowUp'); await shows(MAX_EVENTS - i, true); }
    await page.keyboard.press('Home');
    await shows(1, true);
    await page.click('#trace-failure');
    await position(failure);
    await page.locator('#trace-events').scrollIntoViewIfNeeded();
    await shows(failure, true);
    if (process.env.RND_SHOTS) await page.screenshot({ path: join(process.env.RND_SHOTS, `screen-${density}x-failure.png`) });
    // By scrolling alone: the end, the start and the middle of the file.
    await scrollTo(1);
    await shows(MAX_EVENTS, false);
    await page.locator('#trace-events').hover();
    await page.mouse.wheel(0, -3000);
    await page.waitForFunction(last => {
      const row = document.elementsFromPoint(...(r => [r.left + 30, r.top + 100])(document.getElementById('trace-events').getBoundingClientRect())).find(node => node.id.startsWith('trace-row-'));
      return row && Number(row.id.slice(10)) < last - 40;
    }, MAX_EVENTS);
    await scrollTo(0);
    await shows(1, false);
    await scrollTo(0.5);
    await shows(MAX_EVENTS / 2, false);
    // A click selects the row under the pointer.
    const box = await page.locator('#trace-events').boundingBox();
    const under = await page.evaluate(([x, y]) => Number(document.elementFromPoint(x, y).closest('[role=option]').getAttribute('aria-posinset')), [box.x + 30, box.y + 100]);
    await page.mouse.click(box.x + 30, box.y + 100);
    await position(under);
    await shows(under, true);
  });
}

test('the worker is covered by the page policy only because it starts from a blob, which needs both worker sources', async t => {
  const browser = await chromium.launch({ executablePath: process.env.RND_CHROMIUM || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(url);
  const [direct] = await Promise.all([page.waitForEvent('worker'), page.evaluate(() => { window.direct = new Worker('../../assets/trace-worker.mjs', { type: 'module' }); })]);
  assert.equal(await direct.evaluate(address => fetch(address).then(() => 'sent', () => 'refused'), url), 'sent', 'a worker loaded from its own address is not covered');
  for (const [sources, workers] of [["'self' blob:", 1], ["'self'", 0], ['blob:', 0]]) {
    await page.route(url, async route => {
      const response = await route.fetch(), body = await response.text();
      assert.ok(body.includes("worker-src 'self' blob:;"));
      await route.fulfill({ response, body: body.replace("worker-src 'self' blob:;", `worker-src ${sources};`) });
    });
    await page.goto(url);
    await page.click('#trace-example');
    await page.waitForFunction(() => document.getElementById('trace-position').textContent === 'Event 1 of 7 matching events');
    assert.equal(page.workers().length, workers, sources);
    await page.unroute(url);
  }
});
