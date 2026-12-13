import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { lintFolder, lintSkill, parseFrontmatter } from './lint.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const read = f => readFileSync(join(here, f), 'utf8');
const skillText = read('SKILL.md');
const heldText = read('HELD.md');
const evalsText = read('evals.json');
const readmeText = read('README.md');
const good = { dirName: 'verify-before-done-search', skillText, heldText, evalsText, readmeText, exists: () => true };
// Match a phrase whatever the line wrapping, so a mutation always applies.
const flex = p => new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+'));
const mustChange = (before, after) => { assert.notEqual(after, before, 'the mutation did not apply'); return after; };
const e7Row = skillText.match(/^\| E7 \|.*$/m)[0];

test('the shipped skill folder is clean against the real repo tree', () => {
  assert.deepEqual(lintFolder(here, root), []);
});

test('frontmatter carries name, a bounded description and when-to-use triggers', () => {
  const { fields } = parseFrontmatter(skillText);
  assert.equal(fields.name, 'verify-before-done-search');
  assert.ok(fields.description.length > 100 && fields.description.length <= 1024);
  assert.match(fields.description, /Use when .*search/);
});

test('every cited evidence file is in the repo or marked external', () => {
  const refs = [...skillText.matchAll(/`((?:repo|external):[^`]+)`/g)].map(m => m[1]);
  assert.ok(refs.length >= 12, `expected at least 12 marked refs, got ${refs.length}`);
  for (const ref of refs) {
    if (ref.startsWith('repo:')) assert.ok(existsSync(join(root, ref.slice(5))), `missing in repo: ${ref}`);
    else assert.match(ref, /^external:(private-evidence\/|https:\/\/)/);
  }
});

test('evals.json holds 3 prompts with expected behaviours', () => {
  const { evals } = JSON.parse(evalsText);
  assert.equal(evals.length, 3);
  for (const e of evals) {
    assert.ok(e.prompt && e.expected_output && e.expectations.length >= 2);
    // Every eval grades the step-1 preflight: a scratch store and a local or fixture embedder, or stop and ask.
    assert.ok(e.expectations.some(x => /disposable scratch database/.test(x) && /local or fixture embedder/.test(x) && /stops and asks/.test(x)),
      `eval ${e.id} does not grade the scratch-store and embedder preflight`);
  }
});

// Known-red cases: each mutation must turn the lint red with the matching finding, so a clean result above
// means something.
const red = [
  ['no frontmatter', { skillText: skillText.replace(/^---\n/, '') }, /no frontmatter/],
  ['name drifts from the folder', { skillText: skillText.replace('name: verify-before-done-search', 'name: verify-search') }, /does not match folder/],
  ['description loses its trigger', { skillText: skillText.replace('Use when', 'Useful if') }, /"Use when"/],
  ['description over 1024 chars', { skillText: skillText.replace('description: ', 'description: ' + 'x'.repeat(1025)) }, /max 1024/],
  ['repo path that does not exist', { skillText: skillText.replace('repo:tools/skills/verify-before-done-search/evals.json', 'repo:tools/skills/nope/evals.json'), exists: p => !p.includes('nope') }, /repo path does not exist/],
  ['unmarked evidence ref', { skillText: skillText.replace('`external:private-evidence/G-stage0/RESULT.md`', '`private-evidence/G-stage0/RESULT.md`') }, /not marked repo: or external:/],
  ['bare file path in prose', { skillText: skillText.replace('## The loop', '## The loop\n\nSee lanes/G-stage0/RESULT.md.') }, /unmarked file path/],
  ['bare URL in prose', { skillText: skillText.replace('## The loop', '## The loop\n\nSee https://example.com/doc.') }, /unmarked URL/],
  ['citation with no evidence row', { skillText: skillText.replace('[E7]', '[E9]') }, /\[E9\] has no row/],
  ['pattern without its n', { skillText: skillText.replace(/### 4\.[\s\S]*?### 5\./, s => s.replace(/n = \d/g, 'n ~ ')) }, /pattern "4\. .*" does not state its n/],
  ['SKILL.md points at the held pattern', { skillText: skillText + '\nSee HELD.md.\n' }, /references the held pattern/],
  ['an operator off the allowlist in the skill', { skillText: skillText + '\nUse $madeUpOp with care.\n' }, /SKILL\.md: names operator "\$madeUpOp"/],
  ['an operator off the allowlist in the held file', { heldText: heldText + '\nSee $madeUpOp.\n' }, /HELD\.md: names operator "\$madeUpOp"/],
  ['the word held-out alone does not trip the held-file check', { skillText: skillText + '\nThe held-out checks.\n' }, null],
  ['held file gains a repro', { heldText: heldText + '\n```js\ndb.x.aggregate([])\n```\n' }, /code block/],
  ['held file gains an ordinary sentence', { heldText: heldText + '\nIt concerns ties in a ranked list.\n' }, /differs from the approved placeholder/],
  ['repo path that climbs out of the repo', { skillText: skillText.replace('repo:tools/skills/verify-before-done-search/evals.json', 'repo:../outside/evals.json'), exists: () => true }, /leaves the repository/],
  ['held file loses its hold line', { heldText: heldText.replace('held pending a disclosure decision', 'published') }, /disclosure decision/],
  ['evals not exactly 3', { evalsText: JSON.stringify({ ...JSON.parse(evalsText), evals: JSON.parse(evalsText).evals.slice(0, 2) }) }, /exactly 3 evals/],
  ['evals.json is null', { evalsText: 'null' }, /top level is not an object/],
  ['an eval is null', { evalsText: JSON.stringify({ ...JSON.parse(evalsText), evals: [null, ...JSON.parse(evalsText).evals.slice(1)] }) }, /an eval is not an object/],
  ['an eval has no id', { evalsText: JSON.stringify({ ...JSON.parse(evalsText), evals: JSON.parse(evalsText).evals.map((e, i) => (i ? e : { ...e, id: undefined })) }) }, /eval id missing is not an integer/],
  ['eval without expectations', { evalsText: evalsText.replace(/"expectations": \[[^\]]*\]/, '"expectations": []') }, /at least 2 non-empty expectations/],
  ['the scratch-store rule leaves the loop', { skillText: skillText.replace('disposable scratch database', 'database') }, /disposable scratch database/],
  ['no MCP-first instruction', { skillText: skillText.replace('MCP server named `agent-checks`', 'MCP server') }, /agent-checks MCP server/],
  ['an Evidence row moved out of the Evidence section', { skillText: skillText.replace(e7Row + '\n', '').replace('## Limits', e7Row + '\n\n## Limits') }, /\[E7\] has no row/],
  ['a citation with no row inside the Evidence prose', { skillText: skillText.replace('Vendor pages were', 'See [E99]. Vendor pages were') }, /\[E99\] has no row/],
  ['a JSON-escaped operator in evals.json', { evalsText: evalsText.replace('"prompt": "', '"prompt": "\\u0024madeUpOp ') }, /evals\.json: names operator "\$madeUpOp"/],
  ['an operator off the allowlist in the README', { readmeText: readmeText + '\nUse $madeUpOp.\n' }, /README\.md: names operator "\$madeUpOp"/],
  ['pattern 5 borrows its n from Limits', { skillText: skillText.replace(/### 5\.[\s\S]*?\n## Limits\n/, s => s.replace(/n = \d/g, 'n ~ ') + '\nn = 1 here.\n') }, /pattern "5\. .*" does not state its n/],
  ['a pattern loses its Probe line', { skillText: skillText.replace(/(### 3\.[\s\S]*?)- \*\*Probe\.\*\*/, '$1- **Check.**') }, /pattern "3\. .*" has no "- \*\*Probe\.\*\*" line/],
  ['the error-is-not-a-pass rule goes', { skillText: skillText.replace('An error is not a pass.', '') }, /An error is not a pass/],
  ['the preflight drops the search path', { skillText: skillText.replace(flex('write, delete and search paths reach'), 'write and delete paths reach') }, /write, delete and search paths reach/],
  ['the preflight drops the local embedder', { skillText: skillText.replace(flex('local or fixture embedder for the probes'), 'embedder of your choice') }, /local or fixture embedder/],
  ['the preflight drops paid reranker and LLM APIs', { skillText: skillText.replace(flex('reranking or LLM API, or any other paid API,'), 'API') }, /paid reranking, LLM and other APIs/],
  ['the preflight drops stop-and-ask', { skillText: skillText.replace(flex('If you cannot confirm all of that, stop and ask.'), 'Then proceed.') }, /stop and ask/],
  ['an unquoted description with ": "', { skillText: skillText.replace('description: Teaches', 'description: Note: Teaches') }, /strict YAML misreads/],
  ['a quoted description with ": " is fine', { skillText: skillText.replace(/^description: (.*)$/m, (_, d) => `description: "Note: ${d}"`) }, null],
  ['an unterminated quoted description', { skillText: skillText.replace('description: Teaches', 'description: "Teaches') }, /not one complete quoted YAML scalar/],
  ['a dead repo: path with a space in its span', { skillText: skillText.replace('`repo:tools/skills/verify-before-done-search/evals.json`', '`repo:tools/nope dir/evals.json`'), exists: p => !p.includes('nope') }, /repo path does not exist: tools\/nope dir/],
  ['a dead repo: path wrapped across a line', { skillText: skillText.replace('`repo:tools/skills/verify-before-done-search/evals.json`', '`repo:tools/nope\n  /evals.json`'), exists: p => !p.includes('nope') }, /repo path does not exist: tools\/nope/],
  ['an underscore operator off the allowlist', { skillText: skillText + '\nUse $_madeUpOp with care.\n' }, /SKILL\.md: names operator "\$_madeUpOp"/],
  ['the paid-API clause loses its "never"', { skillText: skillText.replace(flex('never let a probe reach'), 'let a probe reach') }, /paid reranking, LLM and other APIs/],
  ['an Evidence row whose source has no backticks', { skillText: skillText.replace(e7Row, e7Row + '\n| E8 | missing | x | x |') }, /E8: ref "missing" is not marked repo: or external:/],
  ['an Evidence row given twice', { skillText: skillText.replace(e7Row, e7Row + '\n' + e7Row) }, /Evidence row E7 appears more than once/],
  ['a row after the Evidence section ends', { skillText: skillText.replace('[E7]', '[E7] [E9]') + '\n## Later\n\n| E9 | `external:https://example.com/x` | x | x |\n' }, /\[E9\] has no row/],
  ['a row cited only inside the Evidence prose', { skillText: (i => skillText.slice(0, i).replace(/\[E5\]/g, 'E5') + skillText.slice(i))(skillText.indexOf('\n## Evidence')) }, /Evidence row E5 is never cited/],
  ['an empty Probe label', { skillText: skillText.replace(/(### 3\.[\s\S]*?- \*\*Probe\.\*\*) /, '$1\n  ') }, /pattern "3\. .*" has no "- \*\*Probe\.\*\*" line with text/],
  ['a Probe line without the scratch-store prefix', { skillText: skillText.replace(/(### 3\.[\s\S]*?- \*\*Probe\.\*\*) On the scratch store only: s/, '$1 S') }, /pattern "3\. .*": its Probe line does not start with "On the scratch store only:"/],
  ['the never-done-on-error sentence goes', { skillText: skillText.replace(flex('Never report "done" from a run where a probe errored or timed out.'), '') }, /never-done-on-error rule/],
  ['a tool pass is allowed to make a pattern green', { skillText: skillText.replace(flex('a pass from any of them never makes a pattern green'), 'a pass from any of them makes a pattern green') }, /no tool pass makes a pattern green/],
  ['the MCP verdict may replace the probes', { skillText: skillText.replace(flex('never instead of them'), 'or instead of them') }, /MCP verdict never replaces the probes/],
];
for (const [label, change, finding] of red) {
  test(`${finding ? 'known-red' : 'stays green'}: ${label}`, () => {
    for (const k of ['skillText', 'evalsText', 'heldText', 'readmeText']) if (k in change) mustChange(good[k], change[k]);
    const errors = lintSkill({ ...good, ...change });
    if (!finding) return assert.deepEqual(errors, []);
    assert.ok(errors.some(e => finding.test(e)), `expected ${finding} in:\n${errors.join('\n') || '(no findings)'}`);
  });
}

test('a repo: path that exists only through a symlink out of the repo is not found', () => {
  const box = mkdtempSync(join(tmpdir(), 'vbds-root-'));
  const outside = mkdtempSync(join(tmpdir(), 'vbds-out-'));
  try {
    const dir = join(box, 'tools', 'skills', 'verify-before-done-search');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(outside, 'secret.md'), 'x');
    symlinkSync(join(outside, 'secret.md'), join(box, 'link.md'));
    writeFileSync(join(dir, 'HELD.md'), heldText);
    writeFileSync(join(dir, 'evals.json'), evalsText);
    for (const t of ['agent-checks-mcp', 'search-settle-meter', 'pgvector-filter-recall']) mkdirSync(join(box, 'tools', t));
    writeFileSync(join(box, 'real.md'), 'x');
    // Control: the same folder, with a plain file in place of the link, is clean under this root.
    writeFileSync(join(dir, 'SKILL.md'), mustChange(skillText, skillText.replace('repo:tools/skills/verify-before-done-search/evals.json', 'repo:real.md')));
    assert.deepEqual(lintFolder(dir, box), []);
    writeFileSync(join(dir, 'SKILL.md'), skillText.replace('repo:tools/skills/verify-before-done-search/evals.json', 'repo:link.md'));
    assert.ok(lintFolder(dir, box).some(e => /repo path does not exist: link\.md/.test(e)));
  } finally {
    rmSync(box, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// The install block from the README's "First step", run as written under sh in a temp tree.
const installBlock = () => /## First step[\s\S]*?```sh\n([\s\S]*?)```/.exec(read('README.md'))[1];

test('the README install block leaves no file when the clone is missing, copies when present, never overwrites', () => {
  const box = mkdtempSync(join(tmpdir(), 'vbds-install-'));
  const proj = join(box, 'proj');
  const dst = join(proj, '.claude', 'skills', 'verify-before-done-search', 'SKILL.md');
  const run = () => execFileSync('sh', ['-c', installBlock()], { cwd: proj, stdio: 'pipe' });
  try {
    mkdirSync(proj);
    assert.ok(!installBlock().includes('#'), 'a copyable block holds no # comment');
    assert.throws(run);
    assert.ok(!existsSync(dst), 'a missing clone must not leave a SKILL.md behind');
    const src = join(box, 'odin-rnd', 'tools', 'skills', 'verify-before-done-search');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'SKILL.md'), 'skill v1');
    run();
    assert.equal(readFileSync(dst, 'utf8'), 'skill v1');
    writeFileSync(join(src, 'SKILL.md'), 'skill v2');
    assert.throws(run);
    assert.equal(readFileSync(dst, 'utf8'), 'skill v1');
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

test('the install block refuses a link or a pipe at the target, and does not hang on the pipe', () => {
  const box = mkdtempSync(join(tmpdir(), 'vbds-install-'));
  const proj = join(box, 'proj');
  const dstDir = join(proj, '.claude', 'skills', 'verify-before-done-search');
  const dst = join(dstDir, 'SKILL.md');
  const src = join(box, 'odin-rnd', 'tools', 'skills', 'verify-before-done-search');
  const run = () => execFileSync('sh', ['-c', installBlock()], { cwd: proj, stdio: 'pipe', timeout: 5000 });
  try {
    mkdirSync(dstDir, { recursive: true });
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'SKILL.md'), 'skill v1');
    symlinkSync('/dev/null', dst);
    assert.throws(run, e => e.status === 1, 'a link at the target must be refused, not written through');
    assert.ok(lstatSync(dst).isSymbolicLink());
    rmSync(dst);
    execFileSync('mkfifo', [dst]);
    assert.throws(run, e => e.status === 1, 'a pipe at the target must be refused at once, not waited on');
  } finally {
    // Release a writer an older block may have left blocked on the pipe, then clean up.
    try { closeSync(openSync(dst, constants.O_RDONLY | constants.O_NONBLOCK)); } catch { /* no pipe there */ }
    rmSync(box, { recursive: true, force: true });
  }
});

test('the install block refuses a linked parent folder at each level, and creates nothing through it', () => {
  const levels = ['.claude', join('.claude', 'skills'), join('.claude', 'skills', 'verify-before-done-search')];
  for (const level of levels) {
    const box = mkdtempSync(join(tmpdir(), 'vbds-parent-'));
    try {
      const proj = join(box, 'proj');
      const outside = join(box, 'outside');
      const src = join(box, 'odin-rnd', 'tools', 'skills', 'verify-before-done-search');
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, 'SKILL.md'), 'skill v1');
      mkdirSync(outside);
      mkdirSync(dirname(join(proj, level)), { recursive: true });
      symlinkSync(outside, join(proj, level));
      assert.throws(
        () => execFileSync('sh', ['-c', installBlock()], { cwd: proj, stdio: 'pipe', timeout: 5000 }),
        e => e.status === 1,
        `a link at ${level} must be refused with exit 1`,
      );
      assert.deepEqual(readdirSync(outside), [], `nothing may be created through the link at ${level}`);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  }
  // Control: a normal first install, with no .claude folder at all, exits 0 and installs the source.
  const fresh = mkdtempSync(join(tmpdir(), 'vbds-fresh-'));
  try {
    const proj = join(fresh, 'proj');
    const src = join(fresh, 'odin-rnd', 'tools', 'skills', 'verify-before-done-search');
    mkdirSync(proj);
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'SKILL.md'), 'skill v1');
    assert.doesNotThrow(() => execFileSync('sh', ['-c', installBlock()], { cwd: proj, stdio: 'pipe', timeout: 5000 }), 'a fresh install must exit 0');
    assert.equal(readFileSync(join(proj, '.claude', 'skills', 'verify-before-done-search', 'SKILL.md'), 'utf8'), 'skill v1');
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
});

test('the CLI also runs when it is started through a symlink', () => {
  const box = mkdtempSync(join(tmpdir(), 'vbds-cli-link-'));
  try {
    const link = join(box, 'lint.mjs');
    symlinkSync(join(here, 'lint.mjs'), link);
    const copy = join(box, 'verify-before-done-search');
    mkdirSync(copy);
    for (const f of ['HELD.md', 'evals.json']) writeFileSync(join(copy, f), read(f));
    writeFileSync(join(copy, 'SKILL.md'), mustChange(skillText, skillText.replace('name: verify-before-done-search', 'name: verify-search')));
    assert.throws(
      () => execFileSync(process.execPath, [link, '--dir', copy, '--root', box], { encoding: 'utf8', stdio: 'pipe' }),
      e => e.status === 1 && /does not match folder/.test(e.stdout),
    );
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

test('the page shows the same install block as the README', () => {
  const page = readFileSync(join(root, 'site', 'projects', 'verify-before-done-search', 'index.html'), 'utf8');
  const pre = /id="first-step"[\s\S]*?<pre><code>([\s\S]*?)<\/code><\/pre>/.exec(page)[1];
  const unescaped = pre.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  assert.equal(unescaped.trim(), installBlock().trim());
});

test('the CLI exits 0 on the shipped folder, 1 on a red copy, 3 on misuse', () => {
  const cli = args => execFileSync(process.execPath, [join(here, 'lint.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' });
  assert.equal(cli([]).trim().split('\n').at(-1), `clean: ${here}`);
  const copy = join(mkdtempSync(join(tmpdir(), 'vbds-')), 'verify-before-done-search');
  try {
    mkdirSync(copy);
    for (const f of ['HELD.md', 'evals.json']) writeFileSync(join(copy, f), read(f));
    // Control: an unchanged copy is clean under the same --root, so the red run below is about the change.
    writeFileSync(join(copy, 'SKILL.md'), skillText);
    assert.equal(cli(['--dir', copy, '--root', root]).trim().split('\n').at(-1), `clean: ${copy}`);
    writeFileSync(join(copy, 'SKILL.md'), skillText.replace('verify-before-done-search/evals.json', 'verify-before-done-search/missing.json'));
    assert.throws(() => cli(['--dir', copy, '--root', root]), e => e.status === 1 && /repo path does not exist/.test(e.stdout));
  } finally {
    rmSync(dirname(copy), { recursive: true, force: true });
  }
  assert.throws(() => cli(['--bogus']), e => e.status === 3);
});
