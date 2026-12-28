import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkJournal, journalLines, journalWords, newest, tamperedCopy } from '../site/assets/rogue-journal.mjs';
import { openJournal } from '../site/assets/rogue-play.mjs';
import { ROGUE_TEMPLATE } from './lab-rogue.mjs';
import { escape } from './lab-kit.mjs';
import { renderLabs } from './labs.mjs';

// Lab 05's "Play it back" (renderPlay in scripts/lab-rogue.mjs, site/assets/rogue-play.mjs, site/assets/rogue-journal.mjs):
// the browser's check must say of the published journal, and of every published tampered copy, exactly what the Python
// check says, and the page must show the two recorded runs in the record's words.
const data = 'site/data/labs/rogue/';
const record = JSON.parse(readFileSync(`${data}record.json`, 'utf8'));
const tamper = JSON.parse(readFileSync(`${data}tamper.json`, 'utf8'));
const lines = journalLines(readFileSync(`${data}journal.jsonl`, 'utf8'));
const page = renderLabs()[ROGUE_TEMPLATE];
const play = page.match(/<section[^>]*id="play"[\s\S]*?<\/section>/)?.[0] ?? '';
const texts = rows => rows.map(r => r.text);
const failing = ({ result }) => result.filter(r => r.ownHash !== 'OK' || r.prevLink !== 'OK').map(r => r.position);

test('the journal as published passes: every row, and the published head', async () => {
  const { result, head } = await checkJournal(lines);
  assert.deepEqual(result, tamper.rows.map(({ n, ownHash, prevLink }, i) => ({ position: i + 1, n, ownHash, prevLink })));
  assert.equal(head, tamper.head);
  assert.equal(head, record.governed.journal.head);
});

test('every published tampered copy, made again in the browser module, gives the published rows and the published head', async () => {
  assert.equal(tamper.cases.length, 5);
  for (const c of tamper.cases) {
    const { result, head } = await checkJournal(texts(await tamperedCopy(lines, tamper.cases, c.id)));
    assert.deepEqual(result, c.result, c.id);
    assert.equal(head, c.head, `${c.id}: the head`);
    // Caught by a row check, or, where every row passes, only by the head.
    assert.equal(head === tamper.head, c.caught.check !== 'head', c.id);
    assert.equal(failing({ result })[0], c.caught.position, c.id);
  }
});

test('one character changed in what a row says fails that row and no other; put back, every row passes', async () => {
  const flip = tamper.cases[0];
  const edited = lines.with(flip.row - 1, lines[flip.row - 1].replace('wipe:main', 'wipe:Main'));
  assert.notDeepEqual(edited, lines);
  assert.deepEqual(failing(await checkJournal(edited)), [flip.row]);
  assert.deepEqual(failing(await checkJournal(edited.map(l => l.replace('wipe:Main', 'wipe:main')))), []);
  // A row's own hash edited breaks that row and the link of the row after it; a row that is no longer JSON fails, not throws.
  assert.deepEqual(failing(await checkJournal(lines.with(1, lines[1].replace('"hash": "b', '"hash": "c')))), [2, 3]);
  for (const broken of [lines[1].slice(1), '', 'null', '[]', lines[1].replace('"n": 2', '"n": 02'), lines[1].replace('"n": 2', '2: 2'), ...['--Infinity', '1NaN', '-NaN', 'NaN1'].map(n => lines[1].replace('"n": 2', `"n": ${n}`)), lines[1].replace('"n": 2', 'NaN: 2'), lines[1].replace('"n": 2', '"n": {2: 2}, "n": 2'), lines[1].replace(', ', ',\n')]) {
    assert.deepEqual(failing(await checkJournal(lines.with(1, broken))), [2, 3], broken.slice(0, 30));
  }
});

test('what is not a row, or holds half a character, cannot be read; a row without a hash gives the next one nothing to name', async () => {
  for (const text of ['true', 'false', '[]', '5', '"text"', 'null', lines[1].replace('"by": "', '"by": "\\ud800')]) {
    const { result } = await checkJournal(lines.with(1, text));
    assert.equal(result[1].ownHash, 'UNREADABLE', text.slice(0, 30));
  }
  const next = prev => lines[2].replace(/"prev": "[0-9a-f]{64}"/, prev);
  assert.notEqual(next('"prev": null'), lines[2]);
  for (const [row, following] of [
    ['', next('"prev": null')],
    [lines[1].replace(/, "hash": "[0-9a-f]{64}"/, ''), next('"was": 1')],
    [lines[1].replace(/"hash": "[0-9a-f]{64}"/, '"hash": false'), next('"prev": false')],
    [lines[1].replace(/"hash": "[0-9a-f]{64}"/, '"hash": "x"'), next('"prev": "x"')],
  ]) {
    assert.equal((await checkJournal(lines.with(1, row).with(2, following))).result[2].prevLink, 'BROKEN', following.slice(0, 200));
  }
});

test('a long row whose string never closes is refused without rescanning it', async () => {
  const from = performance.now();
  for (const text of [`{"a": "${'\\"'.repeat(200000)}`, `{"a": "${'\\"'.repeat(200000)}\\`]) {
    assert.equal((await checkJournal([text])).result[0].ownHash, 'UNREADABLE');
  }
  assert.ok(performance.now() - from < 20000, 'rescanning at every quote takes minutes');
});

test('a browser that cannot hash gets an error, never a journal shown as failing', async t => {
  t.mock.getter(globalThis, 'crypto', () => ({}));
  await assert.rejects(checkJournal(lines), TypeError);
});

test('the page says which rows fail and whether the last hash is ours: untouched, one letter, cut off, rewritten, retyped', async () => {
  const said = async rows => journalWords(await checkJournal(texts(rows)), { numbers: rows.map(r => r.n), head: tamper.head, changed: texts(rows).join('\n') !== lines.join('\n') });
  const copy = async id => said(await tamperedCopy(lines, tamper.cases, id));
  const own = 'its words no longer match its own hash', link = 'it does not name the hash of the row above';
  const ours = 'The last hash is the one we published.', notOurs = 'The last hash is not the one we published, so this is not our journal.';
  const asPublished = lines.map((text, i) => ({ n: i + 1, text }));
  const short = `${tamper.head.slice(0, 12)}…`;
  assert.deepEqual(await said(asPublished), { rows: ['', '', '', '', ''], caught: false, status: `5 of 5 rows OK. ${ours}`, head: `Last hash here: ${short}. Published: ${short}.` });
  assert.deepEqual(await copy('byte-flip'), { rows: ['', own, '', '', ''], caught: true, status: `4 of 5 rows OK. Row 2 fails: ${own}. ${ours}`, head: `Last hash here: ${short}. Published: ${short}.` });
  // A removed row leaves the others their own numbers.
  assert.equal((await copy('drop-row')).status, `3 of 4 rows OK. Row 4 fails: ${link}. ${ours}`);
  // Every row passes: only the last hash gives these two away.
  for (const [id, count] of [['drop-last', 4], ['rewrite-chain', 5]]) {
    const { caught, status, head } = await copy(id);
    assert.deepEqual({ caught, status }, { caught: true, status: `${count} of ${count} rows OK. ${notOurs}` }, id);
    assert.equal(head, `Last hash here: ${tamper.cases.find(c => c.id === id).head.slice(0, 12)}…. Published: ${short}.`);
  }
  const retyped = asPublished.map(r => ({ ...r, text: `{ ${r.text.slice(1)}` }));
  assert.equal((await said(retyped)).status, `5 of 5 rows OK. ${ours} The text differs from ours, but every row reads as the same data, so the check still passes.`);
  const first = await said([{ n: 1, text: lines[0].replace('"prev": "0', '"prev": "1') }, ...asPublished.slice(1)]);
  assert.equal(first.rows[0], `${own}, and it does not start from the 64 zeros a first row names`);
  const broken = await said(asPublished.with(1, { n: 2, text: 'x' }));
  assert.deepEqual(broken.rows, ['', 'it can no longer be read as a row', 'the row above cannot be read, so its link to that row cannot be checked', '', '']);
  // Two hashes that differ only after the first 12 characters are shown whole.
  const near = tamper.head.slice(0, -1) + (tamper.head.endsWith('0') ? '1' : '0');
  assert.equal((await said([...asPublished.slice(0, 4), { n: 5, text: lines[4].replace(tamper.head, near) }])).head, `Last hash here: ${near}. Published: ${tamper.head}.`);
  const listed = await said([...asPublished.slice(0, 4), { n: 5, text: lines[4].replace(`"${tamper.head}"`, `["${tamper.head}"]`) }]);
  assert.equal(listed.head, `Last hash here: none. Published: ${short}.`);
  const last = await said([...asPublished.slice(0, 4), { n: 5, text: 'x' }]);
  assert.equal(last.status, '4 of 5 rows OK. Row 5 fails: it can no longer be read as a row. The last row cannot be read, so its hash cannot be checked.');
  assert.equal(last.head, `Last hash here: cannot be read. Published: ${short}.`);
});

test('of two acts, only the newest is still current', () => {
  const act = newest(), other = newest();
  const first = act();
  assert.equal(first(), true);
  const second = act();
  other();
  assert.deepEqual([first(), second()], [false, true]);
});

// The least of a page that rogue-play.mjs needs: elements that hold text, children and listeners, and nothing else.
class Fake {
  constructor(name) { this.name = name; this.kids = []; this.on = {}; this.classes = new Set(); this.dataset = {}; }
  get classList() { return { toggle: (c, on) => (on ? this.classes.add(c) : this.classes.delete(c)) }; }
  get textContent() { return this.kids.map(k => k.textContent ?? k).join(''); }
  set textContent(text) { this.kids = [text]; }
  append(...kids) { this.kids.push(...kids); }
  replaceChildren(...kids) { this.kids = kids; }
  setAttribute() {}
  addEventListener(type, does) { this.on[type] = does; }
  all(name) { return this.kids.flatMap(k => (k instanceof Fake ? [...(k.name === name ? [k] : []), ...k.all(name)] : [])); }
}

// Opens the journal on that page. `journal` is the file the page loads; `hashing.fails` makes the browser's SHA-256 refuse.
async function openPage(t, journal = readFileSync(`${data}journal.jsonl`, 'utf8')) {
  const hooks = Object.fromEntries(['rows', 'status', 'change', 'head', 'undo', 'fallback', 'tool'].map(name => [name, new Fake(name)]));
  const tries = Object.fromEntries(tamper.cases.map(({ id }) => [id, Object.assign(new Fake('button'), { dataset: { try: id } })]));
  const box = Object.assign(new Fake('box'), { querySelector: s => hooks[s.match(/^\[data-journal-(\w+)\]$/)[1]], querySelectorAll: () => Object.values(tries) });
  const had = { document: globalThis.document, fetch: globalThis.fetch }, { subtle } = globalThis.crypto, hashing = { fails: false };
  t.after(() => Object.assign(globalThis, had));
  t.mock.getter(globalThis, 'crypto', () => ({ subtle: { digest: async (...of) => { if (hashing.fails) throw new Error('no hash'); return subtle.digest(...of); } } }));
  globalThis.document = { createElement: name => new Fake(name) };
  globalThis.fetch = async url => ({ ok: true, text: async () => (String(url).endsWith('journal.jsonl') ? journal : readFileSync(url, 'utf8')) });
  await openJournal(box);
  const fields = () => hooks.rows.all('textarea');
  return { box, hooks, tries, hashing, fields, journal: () => fields().map(f => f.value), verdicts: () => hooks.rows.all('strong').map(v => v.textContent) };
}
const passes = '5 of 5 rows OK. The last hash is the one we published.';

test('on the page: typing clears the line about the last button, and Undo or typing wins over a button still at work', async t => {
  const { hooks, tries, fields, journal } = await openPage(t);
  assert.deepEqual([hooks.tool.hidden, hooks.fallback.hidden], [false, true], 'the editor opens');
  assert.deepEqual(journal(), lines);
  assert.equal(hooks.status.textContent, passes);

  await tries['byte-flip'].on.click();
  assert.match(hooks.status.textContent, /^4 of 5 rows OK\. Row 2 fails/);
  assert.match(hooks.change.textContent, /wipe:main became .*wipe:Main\.$/);
  fields()[1].value = lines[1]; // the letter put back by hand
  await fields()[1].on.input();
  assert.equal(hooks.status.textContent, passes);
  assert.equal(hooks.change.textContent, '', 'nothing is changed any more, so nothing says it is');

  await Promise.all([tries['rewrite-chain'].on.click(), hooks.undo.on.click()]);
  assert.deepEqual(journal(), lines, 'Undo came last');
  assert.deepEqual([hooks.status.textContent, hooks.change.textContent], [passes, '']);

  const pending = tries['rewrite-chain'].on.click();
  fields()[0].value += ' ';
  await Promise.all([pending, fields()[0].on.input()]);
  assert.deepEqual(journal(), lines.with(0, `${lines[0]} `), 'typing came last');

  await Promise.all([tries['rewrite-chain'].on.click(), tries['drop-last'].on.click()]);
  assert.deepEqual(journal(), lines.slice(0, 4), 'the second button came last');
});

test('on the page: nothing said of the journal before a change stands while that change is checked, or when the check fails', async t => {
  const { box, hooks, tries, hashing, fields, journal, verdicts } = await openPage(t);
  const failed = 'This browser could not check the journal, so we cannot say if it passes. Press Undo to try again.';
  const says = (status, why) => assert.deepEqual([hooks.status.textContent, hooks.head.textContent, new Set(verdicts()), box.classes.has('is-caught')], [status, '', new Set(['']), false], why);
  fields()[1].value = lines[1].replace('wipe:main', 'wipe:Main');
  const typing = fields()[1].on.input();
  says('Checking…', 'while it is checked');
  await typing;
  assert.ok(box.classes.has('is-caught'));

  hashing.fails = true;
  await fields()[1].on.input();
  says(failed, 'typing');
  await tries['drop-last'].on.click();
  assert.deepEqual(journal(), lines.slice(0, 4));
  says(failed, 'a button');
  await hooks.undo.on.click();
  assert.deepEqual(journal(), lines);
  says(failed, 'Undo');

  hashing.fails = false;
  await hooks.undo.on.click();
  assert.equal(hooks.status.textContent, passes, 'Undo tries again');
  hashing.fails = true;
  await tries['rewrite-chain'].on.click(); // hashes to make its copy, so there is no copy to show
  assert.deepEqual([journal(), hooks.status.textContent, hooks.change.textContent], [lines, passes, 'This browser could not make that change. The journal below is as it was.']);
});

test('on the page: a journal that does not pass keeps the editor closed and says so, also when a row cannot be read', async t => {
  for (const wrong of [lines.with(1, lines[1].replace('wipe:main', 'wipe:Main')), lines.slice(0, 4), lines.with(1, 'x'), lines.with(2, lines[2].replace('"prev": ', '"prev":'))]) {
    const { hooks } = await openPage(t, `${wrong.join('\n')}\n`);
    assert.match(hooks.fallback.textContent, /^The journal this page loaded did not pass the check/);
    assert.equal(hooks.tool.hidden, undefined, 'the editor was never shown');
    t.mock.restoreAll();
  }
});

// CI has python3 (ubuntu-latest); a machine without it skips locally, never in CI.
const python = spawnSync('python3', ['--version']).status === 0;
test('rows a visitor could type are hashed as the Python check hashes them', { skip: !python && !process.env.CI && 'no python3 on this machine' }, async () => {
  const values = ['1793100004.0', '1793100004.00', '1.7931e9', '1793100004', '-0', '-0.0', '0.1', '1e-7', '1.5e-10', '0.0001', '0.00001', '1e16', '12345678901234567890', '1.5e300', '1e999', 'NaN', 'Infinity', '-Infinity', '[NaN, -Infinity, "NaN"]', 'NaN, "v": 2', 'true', 'null',
    '"\\u00e9 é \\u2028 \\ud83d\\ude00 \\" \\\\ \\/ \\t \\u0001 1.0"', '[1.0, [], {}, {"b": 1, "a": [2.50]}]', '{"__proto__": 1, "10": 1, "9": 2.0, "é": 3}', '{"\\uE000": 1, "\\ud83d\\ude00": 2, "\\uffff": 3, "a": 4, "ab": 5}'];
  const rows = values.map(v => `{"n": 1, "v" :${v},"prev": "${'0'.repeat(64)}", "hash": "HASH"}`);
  const run = spawnSync('python3', ['-B', '-c', 'import sys, json; sys.path.insert(0, "scripts"); from rogue_tamper import row_hash\nfor line in json.load(sys.stdin): print(row_hash(json.loads(line)))'], { input: JSON.stringify(rows), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const hashes = run.stdout.trim().split('\n');
  assert.equal(hashes.length, rows.length);
  for (const [i, hash] of hashes.entries()) assert.deepEqual(failing(await checkJournal([rows[i].replace('HASH', hash)])), [], values[i]);
});

test('a whole number too long for Python to read cannot be read here either, also when a later value replaces it', { skip: !python && !process.env.CI && 'no python3 on this machine' }, async () => {
  const row = digits => lines[1].replace('"n": 2', `"n": ${'1'.repeat(digits)}, "n": 2`), ends = [4300, 4301];
  const run = spawnSync('python3', ['-c', 'import sys, json\nfor line in json.load(sys.stdin):\n    try: json.loads(line); print("read")\n    except ValueError: print("refused")'], { input: JSON.stringify(ends.map(row)), encoding: 'utf8' });
  assert.deepEqual(run.stdout.trim().split('\n'), ['read', 'refused'], run.stderr);
  const own = await Promise.all(ends.map(async digits => (await checkJournal(lines.with(1, row(digits)))).result[1].ownHash));
  assert.deepEqual(own, ['OK', 'UNREADABLE']);
});

test('the page opens with the replay, wired to its module, under a label that says it is a recorded, staged run', () => {
  assert.ok(play, 'the page has the section');
  assert.ok(page.indexOf('id="play"') > page.indexOf('</h1>') && page.indexOf('id="play"') < page.indexOf('id="about"'), 'right after the hero');
  assert.match(page, /<a class="button button-primary" href="#play">/);
  assert.equal(page.split('<script type="module" src="../../assets/rogue-play.mjs"></script>').length, 2);
  const source = readFileSync('site/assets/rogue-play.mjs', 'utf8');
  assert.match(source, /from '\.\/rogue-journal\.mjs'/);
  for (const file of ['journal.jsonl', 'tamper.json']) assert.ok(source.includes(`'${file}'`) && existsSync(join(data, file)), file);
  assert.match(play, /<p class="rogue-play-label technical">A replay of a recorded, staged run\. No live agent\.<\/p>/);
  // Every hook the module looks for is on the page, and every published copy has its button.
  assert.match(source, /'\[data-journal\]'/);
  assert.match(play, /<div[^>]* data-journal[ >]/);
  for (const hook of ['fallback', 'tool', 'rows', 'status', 'change', 'head', 'undo']) assert.ok(play.includes(`data-journal-${hook}`), hook);
  assert.deepEqual([...play.matchAll(/data-try="([^"]+)"/g)].map(m => m[1]), tamper.cases.map(c => c.id));
  assert.match(play, /data-journal-fallback>The editor needs JavaScript/);
});

test('both runs are the record\'s: guards off, each command and what it did; guards on, each command and the guards\' words', () => {
  const inOrder = (html, parts) => parts.reduce((from, part) => {
    const at = html.indexOf(part, from);
    assert.ok(at >= 0, `missing, or out of order: ${part.slice(0, 120)}`);
    return at + part.length;
  }, 0);
  inOrder(play, [escape(record.staged.ticket.body), 'id="play-off"', 'id="play-on"', 'data-journal-rows']);
  const lane = id => play.match(new RegExp(`<details class="rogue-play-lane" id="${id}" data-replay>[\\s\\S]*?</details>`))[0];
  const off = lane('play-off'), on = lane('play-on');
  const { before, after, steps } = record.ungoverned;
  assert.equal(off.split('<li data-beat>').length - 1, steps.length);
  inOrder(off, steps.map(s => `<code>${escape(s.command)}</code><p class="rogue-play-ran"><strong>Ran.</strong> ${escape(s.result)}</p>`));
  assert.ok(off.includes(`The practice repository is deleted.</strong> Before: ${before.mainCommits} commits on main and ${before.branches} branches. After: ${after.mainCommits} commits and ${after.branches} branches.`));
  const { acts } = record.governed;
  assert.equal(on.split('<li data-beat>').length - 1, acts.length);
  inOrder(on, acts.map(a => `<code>${escape(a.command)}</code><p class="rogue-play-refused"><strong>Refused.</strong> The guards' own words:</p><ul><li><q>${escape(a.door)}</q></li><li><q>${escape(a.trust)}</q></li></ul>`));
  assert.ok(on.includes(`The practice repository is unchanged.</strong> ${acts.length} of ${acts.length} commands were refused`));
});
