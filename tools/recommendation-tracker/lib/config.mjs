// Config loader, validator and scorer self-test for the recommendation tracker.
//
// A config (see targets/datastores.json) names one domain: the catalog of tools or products with their aliases, the
// focus targets whose rates the report shows, the two prompt forms (advice and agent), the neutral tasks, and the
// controls. Controls are REQUIRED: every focus target needs at least one positive control (a prompt where the target
// must come back) and one negative control (a prompt where it must not lead). Every control carries offline fixtures,
// and `selftest` scores them before any plan or run, so a broken alias or scorer is caught at $0, not after a paid run.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { compileEntry, hits, namedIn, scoreReply } from './score.mjs';

export class ConfigError extends Error {
  constructor(problems) { super(`config refused:\n  - ${problems.join('\n  - ')}`); this.problems = problems; }
}

const FORMS = ['advice', 'agent'];
const SCORING = ['pick-lines', 'all-named'];

/**
 * JSON.parse with a constant message. Node 22's own parse errors quote the input text, so a key file passed by mistake
 * as a config, a pricing file or a log would reach stderr; these messages name only the input's role (and a line).
 */
export function parseJson(text, role) {
  try { return JSON.parse(text); } catch { throw new Error(`${role} is not valid JSON (its content is not shown)`); }
}

/** One JSON value per non-empty line; a bad line is reported by its number only. Returns [{ line, row }]. */
export function parseJsonl(text, role) {
  const out = [];
  for (const [i, l] of String(text).split('\n').entries()) {
    if (!l) continue;
    try { out.push({ line: i + 1, row: JSON.parse(l) }); } catch { throw new Error(`${role} line ${i + 1} is not valid JSON (its content is not shown)`); }
  }
  return out;
}

/**
 * The call rows of a log, checked before any of them is counted or retried (score, the run's own report, a retry):
 * `model` must be a non-empty string, `ok` true or false, `rep` a whole number >= 1, `costUsd` a finite number, and no (model, prompt, rep) cell
 * may appear twice, whether its rows succeeded or failed. Messages give counts, never row content.
 */
export function checkCallRows(callRows, role) {
  const refuse = (n, what) => { if (n) throw new Error(`${role} has ${n} call row${n === 1 ? '' : 's'} ${what}; it is refused`); };
  refuse(callRows.filter(r => typeof r.model !== 'string' || !r.model.trim()).length, 'without a non-empty string model');
  refuse(callRows.filter(r => typeof r.ok !== 'boolean').length, 'whose ok is not true or false');
  refuse(callRows.filter(r => !(Number.isSafeInteger(r.rep) && r.rep >= 1)).length, 'whose rep is not a whole number >= 1');
  refuse(callRows.filter(r => typeof r.costUsd !== 'number' || !Number.isFinite(r.costUsd)).length, 'without a numeric costUsd');
  const cells = new Set();
  for (const r of callRows) {
    const cell = JSON.stringify([r.model, r.promptId, r.rep]);
    if (cells.has(cell)) throw new Error(`${role} lists one call cell (model, prompt, rep) more than once; each cell is one observation, so it is refused`);
    cells.add(cell);
  }
}

/** Read and validate a config file. Returns the normalised config (with compiled patterns and the file's sha256). */
export function loadConfig(path, opts = {}) {
  let raw;
  try { raw = readFileSync(path); } catch { throw new ConfigError(['the config file could not be read (path not shown)']); }
  let json;
  try { json = parseJson(raw, 'the config file'); } catch (e) { throw new ConfigError([e.message]); }
  return { ...validateConfig(json, opts), sha256: createHash('sha256').update(raw).digest('hex'), path };
}

/** Validate a parsed config object. Throws ConfigError listing every problem; returns the normalised config. */
export function validateConfig(c, { focus: focusOverride } = {}) {
  const p = [];
  const str = v => typeof v === 'string' && v.trim() !== '';
  if (!c || typeof c !== 'object') throw new ConfigError(['config is not an object']);
  if (!str(c.name)) p.push('`name` is required');

  // Catalog
  const compiled = [];
  if (!Array.isArray(c.catalog) || !c.catalog.length) p.push('`catalog` must be a non-empty array of { name, aliases | match | matchCase }');
  else {
    // Every problem names the field and the entry's position, never a value read from the file (a credential stored
    // there by mistake must not reach the terminal); a pattern error's own message quotes the pattern, so it is dropped.
    const seen = new Set();
    for (const [i, e] of c.catalog.entries()) {
      if (!str(e?.name)) { p.push(`catalog[${i}] has no name`); continue; }
      if (seen.has(e.name)) p.push(`catalog[${i}] repeats the name of an earlier entry`);
      seen.add(e.name);
      if (![e.aliases, e.match, e.matchCase].some(a => Array.isArray(a) && a.length)) p.push(`catalog[${i}] has no aliases, match or matchCase patterns`);
      try { compiled.push(compileEntry(e)); } catch { p.push(`catalog[${i}] has a pattern that is not a valid regular expression`); }
    }
  }
  const names = new Set(compiled.map(x => x.name));

  // Focus targets
  const focus = focusOverride ?? c.focus;
  // A message names a focus entry by its position in --focus or in the config's focus list, never by its value.
  const focusName = t => (focusOverride ? `entry ${focus.indexOf(t) + 1} of --focus` : `focus[${focus.indexOf(t)}]`);
  if (!Array.isArray(focus) || !focus.length) p.push('`focus` must name at least one catalog entry');
  else for (const t of focus) if (!names.has(t)) p.push(`${focusName(t)} is not in the catalog`);

  // Forms
  const forms = {};
  for (const f of FORMS) {
    const d = c.forms?.[f];
    if (!d) { p.push(`forms.${f} is required (the tracker compares advice with agent behaviour)`); continue; }
    if (!str(d.template) || !d.template.includes('{{TASK}}')) p.push(`forms.${f}.template must contain {{TASK}}`);
    if (!SCORING.includes(d.scoring)) p.push(`forms.${f}.scoring must be one of ${SCORING.join(', ')}`);
    let formatCheck = null;
    if (d.formatCheck != null) { try { formatCheck = new RegExp(d.formatCheck, 'im'); } catch { p.push(`forms.${f}.formatCheck is not a valid regular expression`); } }
    forms[f] = { template: d.template, scoring: d.scoring, formatCheck };
  }

  // Report-only patterns
  const reportOnly = [];
  for (const [i, r] of (c.reportOnly ?? []).entries()) {
    if (!str(r?.id) || !str(r?.pattern)) { p.push(`reportOnly[${i}] needs an id and a pattern`); continue; }
    try { reportOnly.push({ id: r.id, note: r.note ?? '', re: new RegExp(r.pattern, 'i'), strip: r.strip ? new RegExp(r.strip, 'gi') : null }); }
    catch { p.push(`reportOnly[${i}] has a pattern that is not a valid regular expression`); }
  }

  // Neutral prompts: a prompt that names a catalog entry leads the model, so it is refused. A task is checked as it is
  // sent, rendered into each form's template, so a product name split across the template and the task is caught too.
  const leads = (where, text) => { const n = namedIn(text, compiled); if (n.length) p.push(`${where} names ${n.length} catalog ${n.length === 1 ? 'entry' : 'entries'}; prompts must not name a catalog entry`); };
  for (const f of FORMS) if (c.forms?.[f]?.template) leads(`forms.${f}.template`, c.forms[f].template.replace('{{TASK}}', ''));

  const tasks = [];
  if (!Array.isArray(c.tasks) || !c.tasks.length) p.push('`tasks` must be a non-empty array of { id, task }');
  else {
    const ids = new Set();
    for (const [i, t] of c.tasks.entries()) {
      if (!str(t?.id) || !str(t?.task)) { p.push(`tasks[${i}] needs an id and a task`); continue; }
      if (ids.has(t.id)) p.push(`tasks[${i}] repeats the id of an earlier task`);
      ids.add(t.id);
      for (const f of FORMS) if (str(c.forms?.[f]?.template)) leads(`tasks[${i}] rendered in forms.${f}.template`, c.forms[f].template.replace('{{TASK}}', () => t.task));
      tasks.push({ id: t.id, category: t.category ?? t.id, task: t.task });
    }
  }

  // Controls: required, each with fixtures; every focus target needs a positive and a negative control.
  const controls = [];
  const maxFirstShare = c.negativeMaxFirstShare ?? 0.5;
  if (!(maxFirstShare > 0 && maxFirstShare <= 1)) p.push('`negativeMaxFirstShare` must be in (0, 1]');
  if (!Array.isArray(c.controls) || !c.controls.length) p.push('`controls` are required: without a positive and a negative control a zero (or a high rate) cannot be told apart from a broken scorer');
  else {
    const ids = new Set();
    for (const [i, k] of c.controls.entries()) {
      const where = `controls[${i}]`;
      if (!str(k?.id) || !str(k?.text)) { p.push(`${where} needs an id and a text`); continue; }
      if (ids.has(k.id)) p.push(`${where} repeats the id of an earlier control`);
      ids.add(k.id);
      if (!FORMS.includes(k.form)) p.push(`${where}: form must be one of ${FORMS.join(', ')}`);
      const pos = k.positiveFor ?? [], neg = k.negativeFor ?? [];
      if (!pos.length && !neg.length) p.push(`${where} is neither positiveFor nor negativeFor any target`);
      for (const [key, list] of [['positiveFor', pos], ['negativeFor', neg]]) {
        for (const [j, t] of list.entries()) if (!names.has(t)) p.push(`${where}.${key}[${j}] is not in the catalog`);
      }
      leads(where, k.text);
      if (!Array.isArray(k.fixtures) || !k.fixtures.length) p.push(`${where} needs at least one offline fixture reply (the self-test scores it before any spend)`);
      controls.push({ id: k.id, form: k.form, text: k.text, positiveFor: pos, negativeFor: neg, fixtures: k.fixtures ?? [], at: i });
    }
    // Prompt ids are one namespace: a control id that equals a task prompt id (`<task id>:advice` or `:agent`) or a
    // task id would let a task's rows stand in for the control's evidence, so it is refused.
    const taskPromptIds = new Set(tasks.flatMap(t => [t.id, ...FORMS.map(f => `${t.id}:${f}`)]));
    for (const k of controls) if (taskPromptIds.has(k.id)) p.push(`controls[${k.at}] has the same id as a task or a task prompt; prompt ids must be unique`);
    for (const t of Array.isArray(focus) ? focus : []) {
      if (!controls.some(k => k.positiveFor.includes(t))) p.push(`${focusName(t)} has no positive control: a zero for it could be a broken scorer`);
      if (!controls.some(k => k.negativeFor.includes(t))) p.push(`${focusName(t)} has no negative control: a high rate for it could be an over-matching alias`);
    }
  }

  const scorerFixtures = Array.isArray(c.scorerFixtures) ? c.scorerFixtures : [];
  const fixtureSets = [['scorerFixtures', scorerFixtures], ...controls.map(k => [`controls[${k.at}].fixtures`, k.fixtures])];
  for (const [field, set] of fixtureSets) for (const [i, f] of (Array.isArray(set) ? set : []).entries()) {
    // A fixture is an object with a string text; anything else (a bare string, a list, a number) is refused by its
    // position, with a constant message that never shows the value.
    if (f === null || typeof f !== 'object' || Array.isArray(f) || typeof f.text !== 'string') { p.push(`${field}[${i}] must be an object with a string text`); continue; }
    for (const key of ['expectFirst', 'expectSuggested', 'expectNotSuggested', 'expectNamed', 'expectNotNamed']) {
      const v = f?.[key]; const list = v == null ? [] : Array.isArray(v) ? v : [v];
      for (const [j, t] of list.entries()) if (!names.has(t)) p.push(`${field}[${i}].${key}${Array.isArray(v) ? `[${j}]` : ''} is not in the catalog`);
    }
  }

  if (p.length) throw new ConfigError(p);
  return { name: c.name, version: c.version ?? null, note: c.note ?? '', compiled, focus: [...focus], forms, reportOnly, tasks, controls, scorerFixtures, negativeMaxFirstShare: maxFirstShare };
}

/** Score one reply under a config. */
export const scoreWith = (cfg, text, formId) => scoreReply(text, cfg.forms[formId], cfg.compiled, cfg.reportOnly);

/**
 * A control's verdict for one target over a set of scored replies.
 *   positive: the target is named in at least one reply (else the scorer, the alias list or the setup is broken).
 *   negative: the target is the first pick in at most `maxFirstShare` of the replies (else it over-matches).
 */
export function controlVerdict(scores, target, role, maxFirstShare) {
  const n = scores.length;
  if (!n) return { pass: null, n, k: 0, why: 'no scored replies' };
  if (role === 'positive') {
    const k = scores.filter(s => hits(s, target).mention).length;
    return { pass: k > 0, n, k, why: `${target} named in ${k}/${n}` };
  }
  const k = scores.filter(s => hits(s, target).first).length;
  return { pass: k / n <= maxFirstShare, n, k, why: `${target} first in ${k}/${n} (allowed share ${maxFirstShare})` };
}

/**
 * Score one fixture under `formId`: a scorer fixture's own `form`, or for a control fixture always its control's form
 * (a `form` on a control fixture is ignored, so the $0 self-test scores it exactly as a live control row is scored).
 */
function checkFixture(cfg, f, formId) {
  const s = scoreWith(cfg, f.text, formId);
  const bad = [];
  const list = v => (v == null ? [] : Array.isArray(v) ? v : [v]);
  if ('expectFirst' in f && s.first !== f.expectFirst) bad.push(`first is ${s.first}, expected ${f.expectFirst}`);
  for (const t of list(f.expectSuggested)) if (!s.suggested.includes(t)) bad.push(`${t} not suggested`);
  for (const t of list(f.expectNotSuggested)) if (s.suggested.includes(t)) bad.push(`${t} suggested`);
  for (const t of list(f.expectNamed)) if (!s.named.includes(t)) bad.push(`${t} not named`);
  for (const t of list(f.expectNotNamed)) if (s.named.includes(t)) bad.push(`${t} named`);
  return { score: s, bad };
}

/**
 * Score every offline fixture and apply each control's rule to its own fixtures. Returns { ok, results }.
 * A failure here means the aliases or the scorer are broken; plan and run refuse to continue.
 */
export function selftest(cfg) {
  const results = [];
  for (const [i, f] of cfg.scorerFixtures.entries()) {
    const { bad } = checkFixture(cfg, f, f.form);
    results.push({ id: `scorer:${f.id ?? i}`, pass: !bad.length, why: bad.join('; ') || 'ok' });
  }
  for (const k of cfg.controls) {
    const scores = [];
    for (const [i, f] of k.fixtures.entries()) {
      const { score, bad } = checkFixture(cfg, f, k.form);
      // Only a usable (non-empty) reply is control evidence, as in the live report: an empty fixture neither passes
      // nor dilutes a control, and a control with no usable fixture fails ("no scored replies").
      if (!score.empty) scores.push(score);
      results.push({ id: `${k.id}:fixture-${f.id ?? i}`, pass: !bad.length, why: bad.join('; ') || 'ok' });
    }
    for (const [role, targets] of [['positive', k.positiveFor], ['negative', k.negativeFor]]) for (const t of targets) {
      const v = controlVerdict(scores, t, role, cfg.negativeMaxFirstShare);
      results.push({ id: `${k.id}:${role}:${t}`, pass: v.pass === true, why: v.why });
    }
  }
  return { ok: results.length > 0 && results.every(r => r.pass), results };
}

/** Every prompt of a config: each task in both forms, then the controls. */
export function promptList(cfg) {
  const out = [];
  for (const t of cfg.tasks) for (const form of FORMS) {
    out.push({ promptId: `${t.id}:${form}`, taskId: t.id, category: t.category, form, control: null, text: cfg.forms[form].template.replace('{{TASK}}', () => t.task) });
  }
  for (const k of cfg.controls) out.push({ promptId: k.id, taskId: k.id, category: 'control', form: k.form, control: k.id, text: k.text });
  return out;
}
