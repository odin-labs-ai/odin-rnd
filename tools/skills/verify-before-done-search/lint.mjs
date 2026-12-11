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
  // The source cell counts with or without backticks, so an unmarked source cannot hide its row.
  for (const [, id, ref] of body.matchAll(/^\|\s*([EV]\d+)\s*\|\s*`?([^`|]*?)`?\s*\|/gm)) rows.set(id, ref);
  return rows;
}

export function lintSkill({ dirName, skillText, heldText = '', evalsText = '', readmeText = '', exists = () => false }) {
  const errors = [];
  const fm = parseFrontmatter(skillText);
  if (!fm) return ['SKILL.md: no frontmatter block (--- ... ---) at the top'];
  const { name = '', description = '' } = fm.fields;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) errors.push(`frontmatter: name "${name}" is not kebab-case <= 64 chars`);
  if (dirName && name !== dirName) errors.push(`frontmatter: name "${name}" does not match folder "${dirName}"`);
  if (!description) errors.push('frontmatter: description is missing');
  if (description.length > 1024) errors.push(`frontmatter: description is ${description.length} chars (max 1024)`);
  if (!/\bUse when\b/.test(description)) errors.push('frontmatter: description has no "Use when" trigger clause');
  // A quoted value must be one complete quoted scalar; a plain (unquoted) one may not hold ": " or " #", nor
  // start with an indicator character.
  for (const [key, value] of Object.entries(fm.fields)) {
    if (/^["']/.test(value)) {
      if (!/^"(?:[^"\\]|\\.)*"$|^'(?:[^']|'')*'$/.test(value)) errors.push(`frontmatter: ${key} is not one complete quoted YAML scalar`);
      continue;
    }
    if (/: | #|^[[\]{}&*!|>%@`,?-]/.test(value)) errors.push(`frontmatter: ${key} is a plain YAML scalar that strict YAML misreads (quote it, or drop ": " / " #")`);
  }

  const body = fm.body;
  const evidenceAt = body.indexOf('\n## Evidence');
  if (evidenceAt < 0) errors.push('SKILL.md: no "## Evidence" section');
  const prose = evidenceAt < 0 ? body : body.slice(0, evidenceAt);
  // The Evidence section runs to the next `## ` heading. Rows count only inside it.
  const evidenceEnd = evidenceAt < 0 ? -1 : body.indexOf('\n## ', evidenceAt + 1);
  const evidence = evidenceAt < 0 ? '' : body.slice(evidenceAt, evidenceEnd < 0 ? undefined : evidenceEnd);
  const outside = evidenceAt < 0 ? body : body.slice(0, evidenceAt) + (evidenceEnd < 0 ? '' : body.slice(evidenceEnd));
  const table = evidenceTable(evidence);
  const seen = new Set();
  for (const [, id] of evidence.matchAll(/^\|\s*([EV]\d+)\s*\|/gm)) {
    if (seen.has(id)) errors.push(`Evidence row ${id} appears more than once`);
    seen.add(id);
  }

  // Citations: each [E1]/[V1] anywhere in the body resolves; each row is cited outside the Evidence section.
  const ids = text => new Set([...text.matchAll(/\[([EV]\d+)\]/g)].map(m => m[1]));
  for (const id of ids(body)) if (!table.has(id)) errors.push(`citation [${id}] has no row in the Evidence table`);
  const cited = ids(outside);
  for (const id of table.keys()) if (!cited.has(id)) errors.push(`Evidence row ${id} is never cited`);

  // Marked refs: repo: paths exist; anything else is external: or an error.
  for (const [id, ref] of table) {
    if (ref.startsWith('repo:')) {
      const p = ref.slice(5).split('#')[0];
      if (leavesRepo(p)) errors.push(`${id}: repo path leaves the repository: ${ref.slice(5)}`);
      else if (!exists(p)) errors.push(`${id}: repo path does not exist: ${ref.slice(5)}`);
    } else if (!ref.startsWith('external:')) errors.push(`${id}: ref "${ref}" is not marked repo: or external:`);
  }
  for (const [, path] of body.matchAll(/`repo:([^`]+)`/g)) {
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
    // The patterns block ends at the next `## ` heading, so a pattern cannot borrow an n from Limits.
    const block = prose.slice(patternsAt + 1);
    const nextH2 = block.indexOf('\n## ');
    const sections = (nextH2 < 0 ? block : block.slice(0, nextH2)).split(/\n### /).slice(1);
    if (sections.length < 5) errors.push(`SKILL.md: ${sections.length} patterns, expected at least 5`);
    for (const s of sections) {
      const title = s.split('\n')[0];
      if (!/\bn = \d/.test(s)) errors.push(`pattern "${title}" does not state its n ("n = <number>")`);
      if (!/\[[EV]\d+\]/.test(s)) errors.push(`pattern "${title}" cites no evidence`);
      const probe = /^- \*\*Probe\.\*\* +(\S[\s\S]*?)(?=\n- \*\*|$(?![\s\S]))/m.exec(s);
      if (!probe) { errors.push(`pattern "${title}" has no "- **Probe.**" line with text on it`); continue; }
      // Every probe runs on the scratch store, except the one that only reads the target's version.
      const probeFlat = probe[1].replace(/\s+/g, ' ');
      if (!probeFlat.startsWith('On the scratch store only:') && !probeFlat.includes('read-only, from the target')) {
        errors.push(`pattern "${title}": its Probe line does not start with "On the scratch store only:"`);
      }
    }
  }
  // Whole sentences, whitespace-flattened, so a negation or a half-sentence cannot slip through.
  const bodyFlat = body.replace(/\s+/g, ' ');
  for (const [sentence, what] of [
    ['Never report "done" from a run where a probe errored or timed out. An error is not a pass.', 'the never-done-on-error rule'],
    ['a pass from any of them never makes a pattern green', 'the rule that no tool pass makes a pattern green'],
    ['report it beside the pattern probes, never instead of them', 'the rule that the MCP verdict never replaces the probes'],
  ]) if (!bodyFlat.includes(sentence)) errors.push(`SKILL.md: ${what} is missing or changed ("${sentence}")`);

  // Tooling: the MCP server first, the CLI otherwise.
  if (!/MCP server named `agent-checks`/.test(body)) errors.push('SKILL.md: does not say to use the agent-checks MCP server when present');
  if (!/Otherwise use the command-line tools/.test(body)) errors.push('SKILL.md: no CLI fallback');

  // Every probe writes: the scratch-store rule sits in the loop itself, so it covers all three ways to probe.
  const loopAt = body.indexOf('\n## The loop');
  const loop = loopAt < 0 ? '' : body.slice(loopAt, body.indexOf('\n## ', loopAt + 1) < 0 ? undefined : body.indexOf('\n## ', loopAt + 1));
  const loopFlat = loop.replace(/\s+/g, ' ');
  if (!/disposable scratch database/.test(loopFlat)) errors.push('SKILL.md: the loop section does not require a disposable scratch database before the probes');
  // Each clause of the step-1 preflight, by its own phrase.
  for (const [phrase, what] of [
    ['write, delete and search paths reach', 'cover every system the write, delete and search paths reach'],
    ['local or fixture embedder', 'require a local or fixture embedder'],
    ['never let a probe reach a paid or hosted embedding, reranking or LLM API, or any other paid API', 'rule out paid reranking, LLM and other APIs'],
    ['If you cannot confirm all of that, stop and ask.', 'say to stop and ask'],
  ]) if (!loopFlat.includes(phrase)) errors.push(`SKILL.md: the loop section does not ${what}`);

  // The held pattern stays held.
  if (/held\.md/i.test(skillText)) errors.push('SKILL.md references the held pattern (HELD.md must not be referenced)');
  if (!/held pending a disclosure decision/.test(heldText.replace(/\s+/g, ' '))) errors.push('HELD.md: missing "held pending a disclosure decision"');
  if (/```/.test(heldText)) errors.push('HELD.md: contains a code block (no reproduction may be published)');
  if (squash(heldText) !== squash(HELD_TEXT)) errors.push('HELD.md: text differs from the approved placeholder (lint.mjs HELD_TEXT)');
  // evals.json is scanned as parsed text, so a JSON escape such as $ cannot hide an operator.
  let evalsScan = evalsText;
  try { evalsScan = JSON.stringify(JSON.parse(evalsText)); } catch { /* lintEvals reports the parse error */ }
  for (const [file, text] of [['SKILL.md', skillText], ['HELD.md', heldText], ['evals.json', evalsScan], ['README.md', readmeText]]) {
    for (const [op] of text.matchAll(/\$[A-Za-z_]\w*/g)) {
      if (!ALLOWED_OPERATORS.includes(op)) errors.push(`${file}: names operator "${op}", which is not on the allowlist`);
    }
  }

  errors.push(...lintEvals(evalsText, name));
  return errors;
}

export function lintEvals(evalsText, name) {
  let data;
  try { data = JSON.parse(evalsText); } catch (err) { return [`evals.json: not valid JSON (${err.message})`]; }
  const isObject = x => typeof x === 'object' && x !== null && !Array.isArray(x);
  if (!isObject(data)) return ['evals.json: top level is not an object'];
  const errors = [];
  if (data.skill_name !== name) errors.push(`evals.json: skill_name "${data.skill_name}" is not "${name}"`);
  if (!Array.isArray(data.evals) || data.evals.length !== 3) return [...errors, 'evals.json: expected exactly 3 evals'];
  const ids = new Set();
  for (const e of data.evals) {
    if (!isObject(e)) { errors.push('evals.json: an eval is not an object'); continue; }
    if (!Number.isInteger(e.id)) errors.push(`evals.json: eval id ${JSON.stringify(e.id) ?? 'missing'} is not an integer`);
    else if (ids.has(e.id)) errors.push(`evals.json: duplicate id ${e.id}`);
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
    readmeText: read('README.md'),
    // Exists AND resolves (symlinks followed) to a place under the repository root.
    exists: p => {
      const full = resolve(root, p);
      if (!existsSync(full)) return false;
      const real = realpathSync(full), top = realpathSync(root);
      return real === top || real.startsWith(top + sep);
    },
  });
}

// Run as a CLI when this file is the entry point, also when it was started through a symlink.
const realOrNull = p => { try { return realpathSync(p); } catch { return null; } };
if (process.argv[1] && realOrNull(resolve(process.argv[1])) === realOrNull(fileURLToPath(import.meta.url))) {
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
