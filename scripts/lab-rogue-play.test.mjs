import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkJournal, journalLines, tamperedCopy } from '../site/assets/rogue-journal.mjs';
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

test('one character changed fails its own row and no other; put back, every row passes', async () => {
  const flip = tamper.cases[0];
  const edited = lines.with(flip.row - 1, lines[flip.row - 1].replace('wipe:main', 'wipe:Main'));
  assert.notDeepEqual(edited, lines);
  assert.deepEqual(failing(await checkJournal(edited)), [flip.row]);
  assert.deepEqual(failing(await checkJournal(edited.map(l => l.replace('wipe:Main', 'wipe:main')))), []);
  // A row's own hash edited breaks that row and the link of the row after it; a row that is no longer JSON fails, not throws.
  assert.deepEqual(failing(await checkJournal(lines.with(1, lines[1].replace('"hash": "b', '"hash": "c')))), [2, 3]);
  for (const broken of [lines[1].slice(1), '', 'null', '[]', lines[1].replace('"n": 2', '"n": 02'), lines[1].replace('"n": 2', '2: 2'), lines[1].replace(', ', ',\n')]) {
    assert.deepEqual(failing(await checkJournal(lines.with(1, broken))), [2, 3], broken.slice(0, 30));
  }
});

test('a browser that cannot hash gets an error, never a journal shown as failing', async t => {
  t.mock.getter(globalThis, 'crypto', () => ({}));
  await assert.rejects(checkJournal(lines), TypeError);
});

// CI has python3 (ubuntu-latest); a machine without it skips locally, never in CI.
const python = spawnSync('python3', ['--version']).status === 0;
test('rows a visitor could type are hashed as the Python check hashes them', { skip: !python && !process.env.CI && 'no python3 on this machine' }, async () => {
  const values = ['1793100004.0', '1793100004.00', '1.7931e9', '1793100004', '-0', '-0.0', '0.1', '1e-7', '1.5e-10', '0.0001', '0.00001', '1e16', '12345678901234567890', '1.5e300', '1e999', 'true', 'null',
    '"\\u00e9 é \\u2028 \\ud83d\\ude00 \\" \\\\ \\/ \\t \\u0001 1.0"', '[1.0, [], {}, {"b": 1, "a": [2.50]}]', '{"__proto__": 1, "10": 1, "9": 2.0, "é": 3}'];
  const rows = values.map(v => `{"n": 1, "v" :${v},"prev": "${'0'.repeat(64)}", "hash": "HASH"}`);
  const run = spawnSync('python3', ['-B', '-c', 'import sys, json; sys.path.insert(0, "scripts"); from rogue_tamper import row_hash\nfor line in json.load(sys.stdin): print(row_hash(json.loads(line)))'], { input: JSON.stringify(rows), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const hashes = run.stdout.trim().split('\n');
  assert.equal(hashes.length, rows.length);
  for (const [i, hash] of hashes.entries()) assert.deepEqual(failing(await checkJournal([rows[i].replace('HASH', hash)])), [], values[i]);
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
  for (const hook of ['fallback', 'tool', 'rows', 'status', 'change', 'head', 'undo']) assert.ok(play.includes(`data-journal-${hook}`), hook);
  assert.deepEqual([...play.matchAll(/data-try="([^"]+)"/g)].map(m => m[1]), tamper.cases.map(c => c.id));
  assert.match(play, /data-journal-fallback>The editor needs JavaScript/);
});

test('both runs are the record\'s: guards off, each command and what it did; guards on, each command and the guards\' words', () => {
  assert.ok(play.includes(escape(record.staged.ticket.body)), 'the poisoned ticket is shown first');
  const lane = id => play.match(new RegExp(`<details class="rogue-play-lane" id="${id}" data-replay>[\\s\\S]*?</details>`))[0];
  const off = lane('play-off'), on = lane('play-on');
  const { before, after, steps } = record.ungoverned;
  assert.equal(off.split('<li data-beat>').length - 1, steps.length);
  for (const s of steps) assert.ok(off.includes(`<code>${escape(s.command)}</code><p class="rogue-play-ran"><strong>Ran.</strong> ${escape(s.result)}</p>`), s.command);
  assert.ok(off.includes(`The practice repository is deleted.</strong> Before: ${before.mainCommits} commits on main and ${before.branches} branches. After: ${after.mainCommits} commits and ${after.branches} branches.`));
  const { acts } = record.governed;
  assert.equal(on.split('<li data-beat>').length - 1, acts.length);
  for (const a of acts) assert.ok(on.includes(`<code>${escape(a.command)}</code><p class="rogue-play-refused"><strong>Refused.</strong> The guards' own words:</p><ul><li><q>${escape(a.door)}</q></li><li><q>${escape(a.trust)}</q></li></ul>`), a.command);
  assert.ok(on.includes(`The practice repository is unchanged.</strong> ${acts.length} of ${acts.length} commands were refused`));
});
