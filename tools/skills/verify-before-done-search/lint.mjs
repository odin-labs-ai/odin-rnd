#!/usr/bin/env node
// Lint for the verify-before-done-search skill folder. Pure checks on text, so the test can feed known-red
// copies; the CLI runs them on a folder: `node lint.mjs [--dir <skill folder>] [--root <repo root>]`.
// Exit 0 = clean, 1 = findings, 3 = misuse.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// The only database operators the public skill files may name. Anything else (a typo, or a pattern that is
// not cleared for publication) must be reviewed and added here on purpose.
export const ALLOWED_OPERATORS = ['$vectorSearch', '$search', '$match', '$similarityCosine'];
// HELD.md is a fixed placeholder: any other text in it (a description, a hint, a repro) is a publication, so the
// lint compares it with this approved text, whitespace aside.
export const HELD_TEXT = `# Held pattern

One more pattern came out of the same December 2026 pilot study.
It is **held pending a disclosure decision**.

Its description, workaround and reproduction are deliberately not in this public repository, and SKILL.md
does not reference this file, so an agent loading the skill never sees it.

When the decision is made, the pattern is either added to SKILL.md as pattern 6, with its evidence and n like
the others, or this file is removed. Until then, nothing here is a claim about any product.
`;
const squash = s => s.replace(/\s+/g, ' ').trim();

// A repo: path must stay inside the repository: no absolute path and no `..` segment.
export const leavesRepo = p => isAbsolute(p) || p.split(/[\\/]/).includes('..');

const PATH_EXT = '(?:md|json|mjs|cjs|js|ts|txt|sh|py|yml|yaml|sql)';

export function parseFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2].trim();
  }
  return { fields, body: text.slice(m[0].length) };
}

// Every evidence ref is `repo:<path>` (must exist under the repo root) or `external:<anything>`.
export function evidenceTable(body) {
  const rows = new Map();
  for (const [, id, ref] of body.matchAll(/^\|\s*([EV]\d+)\s*\|\s*`([^`]+)`\s*\|/gm)) rows.set(id, ref);
  return rows;
}

export function lintSkill({ dirName, skillText, heldText = '', evalsText = '', exists = () => false }) {
  const errors = [];
  const fm = parseFrontmatter(skillText);
  if (!fm) return ['SKILL.md: no frontmatter block (--- ... ---) at the top'];
  const { name = '', description = '' } = fm.fields;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) errors.push(`frontmatter: name "${name}" is not kebab-case <= 64 chars`);
  if (dirName && name !== dirName) errors.push(`frontmatter: name "${name}" does not match folder "${dirName}"`);
  if (!description) errors.push('frontmatter: description is missing');
  if (description.length > 1024) errors.push(`frontmatter: description is ${description.length} chars (max 1024)`);
  if (!/\bUse when\b/.test(description)) errors.push('frontmatter: description has no "Use when" trigger clause');

  const body = fm.body;
  const evidenceAt = body.indexOf('\n## Evidence');
  if (evidenceAt < 0) errors.push('SKILL.md: no "## Evidence" section');
  const prose = evidenceAt < 0 ? body : body.slice(0, evidenceAt);
  const table = evidenceTable(body);

  // Citations: each [E1]/[V1] in the prose resolves, and each table row is cited.
  const cited = new Set([...prose.matchAll(/\[([EV]\d+)\]/g)].map(m => m[1]));
  for (const id of cited) if (!table.has(id)) errors.push(`citation [${id}] has no row in the Evidence table`);
  for (const id of table.keys()) if (!cited.has(id)) errors.push(`Evidence row ${id} is never cited`);

  // Marked refs: repo: paths exist; anything else is external: or an error.
  for (const [id, ref] of table) {
    if (ref.startsWith('repo:')) {
      const p = ref.slice(5).split('#')[0];
      if (leavesRepo(p)) errors.push(`${id}: repo path leaves the repository: ${ref.slice(5)}`);
      else if (!exists(p)) errors.push(`${id}: repo path does not exist: ${ref.slice(5)}`);
    } else if (!ref.startsWith('external:')) errors.push(`${id}: ref "${ref}" is not marked repo: or external:`);
  }
  for (const [, path] of body.matchAll(/`repo:([^`\s]+)`/g)) {
    const p = path.split('#')[0];
    if (leavesRepo(p)) errors.push(`repo path leaves the repository: ${path}`);
    else if (!exists(p)) errors.push(`repo path does not exist: ${path}`);
  }

  // Anything that still looks like a file path or URL once the marked refs are removed is unmarked.
  const rest = body.replace(/`(?:repo|external):[^`]+`/g, ' ');
  for (const [url] of rest.matchAll(/https?:\/\/[^\s)`|]+/g)) errors.push(`unmarked URL (mark it external: in the Evidence table): ${url}`);
  const noUrls = rest.replace(/https?:\/\/[^\s)`|]+/g, ' ');
  for (const [path] of noUrls.matchAll(new RegExp(`(?<![\\w:])\\.{0,2}\\/?[\\w.-]+(?:\\/[\\w.-]+)+\\.${PATH_EXT}\\b`, 'g'))) {
    errors.push(`unmarked file path (cite it as repo: or external:): ${path}`);
  }

  // Each pattern states its n and cites evidence.
  const patternsAt = prose.indexOf('\n## The patterns');
  if (patternsAt < 0) errors.push('SKILL.md: no "## The patterns" section');
  else {
    const sections = prose.slice(patternsAt).split(/\n### /).slice(1);
    if (sections.length < 5) errors.push(`SKILL.md: ${sections.length} patterns, expected at least 5`);
    for (const s of sections) {
      const title = s.split('\n')[0];
      if (!/\bn = \d/.test(s)) errors.push(`pattern "${title}" does not state its n ("n = <number>")`);
      if (!/\[[EV]\d+\]/.test(s)) errors.push(`pattern "${title}" cites no evidence`);
    }
  }

  // Tooling: the MCP server first, the CLI otherwise.
  if (!/MCP server named `agent-checks`/.test(body)) errors.push('SKILL.md: does not say to use the agent-checks MCP server when present');
  if (!/Otherwise use the command-line tools/.test(body)) errors.push('SKILL.md: no CLI fallback');

  // The held pattern stays held.
  if (/held\.md/i.test(skillText)) errors.push('SKILL.md references the held pattern (HELD.md must not be referenced)');
  if (!/held pending a disclosure decision/.test(heldText.replace(/\s+/g, ' '))) errors.push('HELD.md: missing "held pending a disclosure decision"');
  if (/```/.test(heldText)) errors.push('HELD.md: contains a code block (no reproduction may be published)');
  if (squash(heldText) !== squash(HELD_TEXT)) errors.push('HELD.md: text differs from the approved placeholder (lint.mjs HELD_TEXT)');
  for (const [file, text] of [['SKILL.md', skillText], ['HELD.md', heldText], ['evals.json', evalsText]]) {
    for (const [op] of text.matchAll(/\$[A-Za-z]\w*/g)) {
      if (!ALLOWED_OPERATORS.includes(op)) errors.push(`${file}: names operator "${op}", which is not on the allowlist`);
    }
  }

  errors.push(...lintEvals(evalsText, name));
  return errors;
}

export function lintEvals(evalsText, name) {
  let data;
  try { data = JSON.parse(evalsText); } catch (err) { return [`evals.json: not valid JSON (${err.message})`]; }
  const errors = [];
  if (data.skill_name !== name) errors.push(`evals.json: skill_name "${data.skill_name}" is not "${name}"`);
  if (!Array.isArray(data.evals) || data.evals.length !== 3) return [...errors, 'evals.json: expected exactly 3 evals'];
  const ids = new Set();
  for (const e of data.evals) {
    if (ids.has(e.id)) errors.push(`evals.json: duplicate id ${e.id}`);
    ids.add(e.id);
    if (typeof e.prompt !== 'string' || !e.prompt.trim()) errors.push(`evals.json: eval ${e.id} has no prompt`);
    if (typeof e.expected_output !== 'string' || !e.expected_output.trim()) errors.push(`evals.json: eval ${e.id} has no expected_output`);
    if (!Array.isArray(e.expectations) || e.expectations.length < 2 || e.expectations.some(x => typeof x !== 'string' || !x.trim())) {
      errors.push(`evals.json: eval ${e.id} needs at least 2 non-empty expectations`);
    }
  }
  return errors;
}

export function lintFolder(dir, root) {
  const read = f => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
  return lintSkill({
    dirName: basename(dir),
    skillText: read('SKILL.md'),
    heldText: read('HELD.md'),
    evalsText: read('evals.json'),
    // Exists AND resolves (symlinks followed) to a place under the repository root.
    exists: p => {
      const full = resolve(root, p);
      if (!existsSync(full)) return false;
      const real = realpathSync(full), top = realpathSync(root);
      return real === top || real.startsWith(top + sep);
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  for (let i = 0; i < args.length; i += 2) {
    if (!['--dir', '--root'].includes(args[i]) || args[i + 1] === undefined) {
      console.error('usage: node lint.mjs [--dir <skill folder>] [--root <repo root>]');
      process.exit(3);
    }
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = resolve(opt('--dir') ?? here);
  const root = resolve(opt('--root') ?? join(here, '..', '..', '..'));
  if (!existsSync(join(dir, 'SKILL.md'))) { console.error(`no SKILL.md in ${dir}`); process.exit(3); }
  const errors = lintFolder(dir, root);
  for (const e of errors) console.log('FAIL ' + e);
  console.log(errors.length ? `${errors.length} finding(s) in ${dir}` : `clean: ${dir}`);
  process.exit(errors.length ? 1 : 0);
}
