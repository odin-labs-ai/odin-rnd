import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const good = { dirName: 'verify-before-done-search', skillText, heldText, evalsText, exists: () => true };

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
  for (const e of evals) assert.ok(e.prompt && e.expected_output && e.expectations.length >= 2);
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
  ['eval without expectations', { evalsText: evalsText.replace(/"expectations": \[[^\]]*\]/, '"expectations": []') }, /at least 2 non-empty expectations/],
  ['no MCP-first instruction', { skillText: skillText.replace('MCP server named `agent-checks`', 'MCP server') }, /agent-checks MCP server/],
];
for (const [label, change, finding] of red) {
  test(`${finding ? 'known-red' : 'stays green'}: ${label}`, () => {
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
    writeFileSync(join(dir, 'SKILL.md'), skillText.replace('repo:tools/skills/verify-before-done-search/evals.json', 'repo:link.md'));
    assert.ok(lintFolder(dir, box).some(e => /repo path does not exist: link\.md/.test(e)));
  } finally {
    rmSync(box, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('the CLI exits 0 on the shipped folder, 1 on a red copy, 3 on misuse', () => {
  const cli = args => execFileSync(process.execPath, [join(here, 'lint.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' });
  assert.equal(cli([]).trim().split('\n').at(-1), `clean: ${here}`);
  const copy = join(mkdtempSync(join(tmpdir(), 'vbds-')), 'verify-before-done-search');
  mkdirSync(copy);
  for (const f of ['HELD.md', 'evals.json']) writeFileSync(join(copy, f), read(f));
  writeFileSync(join(copy, 'SKILL.md'), skillText.replace('verify-before-done-search/evals.json', 'verify-before-done-search/missing.json'));
  try {
    assert.throws(() => cli(['--dir', copy, '--root', root]), e => e.status === 1 && /repo path does not exist/.test(e.stdout));
  } finally {
    rmSync(dirname(copy), { recursive: true, force: true });
  }
  assert.throws(() => cli(['--bogus']), e => e.status === 3);
});
