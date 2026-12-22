// Measures the trace replay page in Chromium on synthetic files. The files and the
// browser profile are temporary. Serve a built site first, with Playwright installed:
//   RND_PREVIEW_URL=http://127.0.0.1:4173/odin-rnd/ NODE_PATH="$(npm root -g)" \
//     node scripts/trace-replay-measure.cjs <output.json> [runs]
// RND_CHROMIUM may name a Chromium executable.
//
// Chromium's CPU throttle slows the page but not its workers. The phone rows
// therefore open the file twice: once the normal way, and once with workers turned
// off, where the whole reader runs in the throttled page. The second is the slow case.
// Their window has a real 3x screen, set by a browser switch: Playwright's own option
// only scales the picture, so it hides what a dense screen does to a long list.
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { cpus, loadavg, tmpdir, platform, arch } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');

const base = process.env.RND_PREVIEW_URL || 'http://127.0.0.1:4173/odin-rnd/';
const FILES = [['5 MiB', 5], ['20 MiB', 20], ['60 MiB', 60], ['33 MiB, short records', 33, { dense: true }]];
const PROFILES = [
  { name: 'desktop', window: [1280, 800], density: 1, throttle: 1, worker: true },
  { name: 'phone size', window: [390, 844], density: 3, throttle: 4, worker: true },
  { name: 'phone size, reader in the page', window: [390, 844], density: 3, throttle: 4, worker: false },
];
const spread = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: Math.round(sorted[Math.floor(sorted.length / 2)]), min: Math.round(sorted[0]), max: Math.round(sorted.at(-1)) };
};

async function measure(file, failureLine, profile) {
  const browser = await chromium.launch({ executablePath: process.env.RND_CHROMIUM || undefined, args: [`--window-size=${profile.window}`, `--force-device-scale-factor=${profile.density}`] });
  let timer;
  try {
    const context = await browser.newContext({ viewport: null });
    const page = await context.newPage();
    if (!profile.worker) await page.addInitScript(() => { delete window.Worker; });
    await page.goto(new URL('projects/agent-trace-replay/', base).href);
    await page.waitForLoadState('networkidle');
    const screen = await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]);
    if (String(screen) !== String([...profile.window, profile.density])) throw new Error(`The window is ${screen}, not what this profile needs.`);
    const session = await context.newCDPSession(page);
    await session.send('Emulation.setCPUThrottlingRate', { rate: profile.throttle });
    const root = await browser.newBrowserCDPSession();
    const { processInfo } = await root.send('SystemInfo.getProcessInfo');
    const renderers = processInfo.filter(p => p.type === 'renderer').map(p => p.id);
    // Resident memory of the renderer process, which holds the page and its worker.
    const memory = () => Math.max(...execFileSync('ps', ['-o', 'rss=', '-p', renderers.join(',')], { encoding: 'utf8' }).trim().split(/\s+/).map(Number)) / 1024;
    const before = memory();
    let peak = before;
    timer = setInterval(() => { peak = Math.max(peak, memory()); }, 25);
    await page.evaluate(() => {
      const probe = window.probe = { gap: 0 };
      let last = performance.now();
      const tick = () => { const now = performance.now(); probe.gap = Math.max(probe.gap, now - last); last = now; setTimeout(tick, 0); };
      tick();
      // Let the last pause end before reading it.
      const settle = async start => { const ms = performance.now() - start; await new Promise(resolve => setTimeout(resolve, 20)); return { ms, gap: probe.gap }; };
      const until = (id, test) => new Promise(resolve => {
        const node = document.getElementById(id), check = () => { if (test(node.textContent)) { seen.disconnect(); resolve(); } };
        const seen = new MutationObserver(check);
        seen.observe(node, { childList: true, characterData: true, subtree: true });
        check();
      });
      document.getElementById('trace-file').addEventListener('change', () => {
        const start = performance.now();
        probe.gap = 0;
        probe.opened = until('trace-status', t => !/^(No trace loaded|Cleared|Reading file)/.test(t))
          .then(async () => ({ ...await settle(start), status: document.getElementById('trace-status').textContent }));
      }, { capture: true });
      probe.search = async () => {
        const start = performance.now(), input = document.getElementById('trace-search');
        probe.gap = 0;
        input.value = 'synthetic-canary';
        input.dispatchEvent(new Event('input'));
        await until('trace-position', t => t === 'Event 1 of 1 matching events');
        return settle(start);
      };
    });
    await page.setInputFiles('#trace-file', file);
    const opened = await page.evaluate(() => window.probe.opened);
    if (!opened.status.startsWith('Trace loaded')) throw new Error(opened.status);
    if (profile.worker !== (page.workers().length === 1)) throw new Error('The reader did not run where this profile needs it.');
    const search = await page.evaluate(() => window.probe.search());
    await page.click('#trace-failure');
    await page.waitForFunction(line => {
      const detail = document.getElementById('trace-detail').textContent;
      const list = document.getElementById('trace-events').getBoundingClientRect(), row = document.querySelector('#trace-events [aria-selected=true]')?.getBoundingClientRect();
      return detail.includes(`source line ${line}`) && detail.includes('Planted failure') && row?.top >= list.top - 1 && row.bottom <= list.bottom + 1;
    }, failureLine);
    const rows = await page.locator('#trace-events [role=option]').count();
    const events = Number(/(\d+) displayed events/.exec(await page.textContent('#trace-summary'))[1]);
    return { openMs: opened.ms, openPauseMs: opened.gap, searchMs: search.ms, searchPauseMs: search.gap, addedPeakMiB: Math.max(peak, memory()) - before, rows, events };
  } finally { clearInterval(timer); await browser.close(); }
}

(async () => {
  const [output, runs = '3'] = process.argv.slice(2);
  if (!output) throw new Error('Name an output file.');
  const { writeSynthetic } = await import('./trace-synthetic.mjs');
  const folder = mkdtempSync(join(tmpdir(), 'trace-measure-'));
  try {
    const results = [], load = [loadavg()[0]];
    for (const [name, size, options] of FILES) {
      const file = join(folder, 'synthetic.jsonl');
      const { lines, failureLine } = writeSynthetic(file, size, options);
      for (const profile of PROFILES) {
        const all = [];
        for (let i = 0; i < Number(runs); i++) all.push(await measure(file, failureLine, profile));
        load.push(loadavg()[0]);
        const of = key => spread(all.map(r => r[key]));
        results.push({ file: name, bytes: statSync(file).size, lines, events: all[0].events, profile: profile.name, cpuThrottle: profile.throttle, windowSize: profile.window.join(' by '), screenPixelsPerPagePixel: profile.density,
          openMs: of('openMs'), longestPagePauseWhileOpeningMs: of('openPauseMs'), searchMs: of('searchMs'), longestPagePauseWhileSearchingMs: of('searchPauseMs'),
          addedPeakMemoryMiB: of('addedPeakMiB'), rowsDrawn: Math.max(...all.map(r => r.rows)) });
        console.log(JSON.stringify(results.at(-1)));
      }
    }
    const browser = await chromium.launch({ executablePath: process.env.RND_CHROMIUM || undefined });
    const version = browser.version();
    await browser.close();
    writeFileSync(output, JSON.stringify({
      about: 'Open time, search time and memory of the trace replay page on synthetic files. Each value is the median, lowest and highest of the runs.',
      command: `node scripts/trace-replay-measure.cjs <output.json> ${runs}`,
      measuredOn: new Date().toISOString().slice(0, 10), runsPerRow: Number(runs), browser: `Chromium ${version}, headless`,
      machine: `${platform()} ${arch()}, ${cpus().length} CPU cores, shared with other work: one-minute load ${Math.min(...load).toFixed(0)} to ${Math.max(...load).toFixed(0)} during the runs`,
      notes: ['Phone rows are emulation on this machine: a 390 by 844 window, a 3x screen and a 4x CPU throttle. No phone was used, and a phone has less memory. Desktop rows use a 1x screen.',
        'The throttle slows the page but not its worker, so the rows with the reader in the page show the slow case.',
        'Memory is the peak resident memory of the browser process that holds the page and its worker, minus its value before opening, sampled about every 25 ms, so a shorter peak can be missed.'],
      results,
    }, null, 2) + '\n');
  } finally { rmSync(folder, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
