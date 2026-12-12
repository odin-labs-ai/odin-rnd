// Aggregate a run log into per-model tables (nominal Wilson 95% intervals, which assume independent replies) and a JSON
// record.
//
// Every call row is re-scored from its raw reply text with the config given here; a score stored in the log is never
// trusted. A call that failed or came back with no text is a failed call, not a zero: it is counted under `failed` and
// left out of every rate.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { checkCallRows, controlVerdict, parseJsonl, scoreWith } from './config.mjs';
import { hits, wilson } from './score.mjs';

export const RECORD_SCHEMA = 'odin-rnd/recommendation-tracker/record@1';
export const LABEL = 'indicative, not a result: one run, model-default sampling, no pre-registration';

/** Read a JSONL run log and re-score its call rows under `cfg`. Messages name the log's role, never its path or text. */
export function loadLog(path, cfg, role = 'the log') {
  let raw;
  try { raw = readFileSync(path); } catch { throw new Error(`${role} could not be read (path not shown)`); }
  return logFromText(raw, cfg, basename(path), role);
}

/** Score a log from its text (the bytes of the file, or the lines a run wrote). */
export function logFromText(raw, cfg, file, role = 'the log') {
  const rows = parseJsonl(raw, role).map(x => x.row);
  return { ...scoreRows(rows, cfg), sha256: createHash('sha256').update(raw).digest('hex'), file };
}

export function scoreRows(rows, cfg) {
  // One log holds one run: a log with two session rows mixes two runs' calls, so it is refused rather than pooled.
  const sessions = rows.filter(r => r.kind === 'session').length;
  if (sessions > 1) throw new Error(`the log holds ${sessions} session rows; one log holds one run, so it is not scored`);
  const session = rows.find(r => r.kind === 'session') ?? null;
  const callRows = rows.filter(r => r.kind === 'call');
  // model a non-empty string, ok a boolean, rep a whole number >= 1, costUsd numeric, and one observation per cell (a
  // model, prompt and rep that appear twice would be counted twice in every interval).
  checkCallRows(callRows, 'the log');
  // Every call row must name a model the session pinned: a row for another model would drop out of every count while
  // its cost stayed in the spend. Such a log is refused (counts only; no id from the log is quoted).
  // A session row that declares an empty models list, or no models list at all, pinned nothing, so no call row could
  // be checked: refused.
  if (session && !Array.isArray(session.models)) throw new Error('the log\'s session row has no models list; it is not scored');
  if (Array.isArray(session?.models) && session.models.length === 0) throw new Error('the log\'s session row pins no model (an empty models list); it is not scored');
  // Each pin must name its model (a non-empty string id); a pin without one would let a call row without a model pass.
  if (Array.isArray(session?.models) && session.models.some(m => typeof m?.id !== 'string' || !m.id.trim())) {
    throw new Error('the log\'s session row pins a model without a non-empty string id; it is not scored');
  }
  const pins = Array.isArray(session?.models) ? new Set(session.models.map(m => m.id)) : null;
  if (pins) {
    const stray = callRows.filter(r => !pins.has(r.model)).length;
    if (stray) throw new Error(`the log has ${stray} call row${stray === 1 ? '' : 's'} for a model its session row did not pin; it is not scored`);
  }
  const calls = callRows.map(r => ({ ...r, score: r.ok ? scoreWith(cfg, r.text, r.form) : null }));
  return { session, calls, rows };
}

const stat = (xs, target) => {
  const k = key => xs.filter(c => hits(c.score, target)[key]).length;
  const n = xs.length, suggested = k('suggested'), first = k('first'), mention = k('mention');
  const r = x => (n ? +(x / n).toFixed(4) : null);
  const ci = x => (n ? wilson(x, n).map(v => +v.toFixed(4)) : null);
  return { n, suggested, first, mention, rate: { suggested: r(suggested), first: r(first), mention: r(mention) }, ci95: { suggested: ci(suggested), first: ci(first), mention: ci(mention) } };
};

const top = (xs, n = 5) => {
  const counts = {};
  for (const c of xs) for (const s of c.score.suggested) counts[s] = (counts[s] ?? 0) + 1;
  return Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);
};

/** Aggregate a scored log into the record's per-model numbers. */
export function aggregate(log, cfg) {
  const { session, calls } = log;
  const pinned = session?.models ?? [];
  const models = pinned.length ? pinned.map(m => m.id) : [...new Set(calls.map(c => c.model))];
  const good = calls.filter(c => c.ok && c.score && !c.score.empty);
  const perModel = models.map(model => {
    const release = pinned.find(m => m.id === model) ?? { id: model };
    const mine = good.filter(c => c.model === model);
    const tasks = mine.filter(c => !c.control);
    const byForm = f => tasks.filter(c => c.form === f);
    const targets = {};
    for (const t of cfg.focus) {
      const advice = stat(byForm('advice'), t), agent = stat(byForm('agent'), t);
      const gap = advice.n && agent.n ? +(agent.suggested / agent.n - advice.suggested / advice.n).toFixed(4) : null;
      // Intervals that do not overlap are the only gap this tool calls separated; anything else is "not separated at this N".
      // Decided on the full-precision endpoints; ci95 is rounded for display only.
      const [adLo, adHi] = advice.n ? wilson(advice.suggested, advice.n) : [], [agLo, agHi] = agent.n ? wilson(agent.suggested, agent.n) : [];
      const separated = advice.n && agent.n ? (agLo > adHi || adLo > agHi) : null;
      const prompts = Object.fromEntries(['advice', 'agent'].map(f => {
        const ids = [...new Set(byForm(f).map(c => c.promptId))];
        return [f, { n: ids.length, withSuggestion: ids.filter(id => byForm(f).some(c => c.promptId === id && hits(c.score, t).suggested)).length }];
      }));
      const ctl = { positive: [], negative: [] };
      for (const k of cfg.controls) for (const [role, list] of [['positive', k.positiveFor], ['negative', k.negativeFor]]) {
        if (!list.includes(t)) continue;
        // A control's evidence is its own rows only: the row must carry this control's id in its control field.
        const scores = mine.filter(c => c.control === k.id && c.promptId === k.id).map(c => c.score);
        ctl[role].push({ control: k.id, ...controlVerdict(scores, t, role, cfg.negativeMaxFirstShare) });
      }
      // Every configured control counts: one failure gives a failure label, one control with no scored reply gives
      // "controls not run", and "controls passed" needs every positive and every negative control to have run and passed.
      const every = [...ctl.positive, ...ctl.negative];
      let label;
      if (ctl.positive.some(v => v.pass === false)) label = 'positive control failed: a zero here means nothing';
      else if (ctl.negative.some(v => v.pass === false)) label = 'negative control failed: the aliases may over-match';
      else if (!ctl.positive.length || !ctl.negative.length || every.some(v => v.pass !== true)) label = 'controls not run: rates unchecked';
      else label = 'controls passed';
      targets[t] = { advice, agent, gapSuggested: gap, separated, prompts, controls: ctl, label };
    }
    const reportOnly = Object.fromEntries(cfg.reportOnly.map(r => [r.id, tasks.filter(c => c.score.reportOnly[r.id]).length]));
    const all = calls.filter(c => c.model === model);
    // The rates pool the usable replies under the requested id. A reply whose recorded servedModel differs from that id
    // (a routing alias can serve more than one model) is counted here and flagged in the report, never hidden. A row
    // without a servedModel is not counted: nothing was recorded. The served ids are response text and are not copied.
    const servedRows = mine.filter(c => typeof c.servedModel === 'string' && c.servedModel !== '');
    const served = { recorded: servedRows.length, differsFromRequested: servedRows.filter(c => c.servedModel !== model).length,
      distinctIds: new Set(servedRows.map(c => c.servedModel)).size };
    return {
      model, release: { id: release.id, canonicalSlug: release.canonicalSlug ?? null, created: release.created ?? null, pricing: release.pricing ?? null }, served,
      calls: all.length, failed: all.filter(c => !c.ok || c.score?.empty).length,
      format: { advice: `${byForm('advice').filter(c => c.score.format).length}/${byForm('advice').length}`, agent: `${byForm('agent').filter(c => c.score.format).length}/${byForm('agent').length}` },
      targets, share: { advice: top(byForm('advice')), agent: top(byForm('agent')) }, reportOnly,
    };
  });
  return { models: perModel };
}

/** The JSON record: one object per run, per model release. */
export function record(log, cfg, agg = aggregate(log, cfg)) {
  const s = log.session ?? {};
  const configMatches = s.configSha256 ? s.configSha256 === cfg.sha256 : null;
  const end = log.rows?.find(r => r.kind === 'end') ?? null;
  // The spend is the sum of the call rows' costUsd; the end row's own total is kept beside it and checked against it
  // within the rounding of the two (end row and sum to 6 decimals, each call row to 8), so a log whose end row
  // disagrees with its calls is flagged.
  const callRows = (log.rows ?? []).filter(r => r.kind === 'call');
  const callsSpentUsd = +callRows.reduce((sum, r) => sum + (Number.isFinite(r.costUsd) ? r.costUsd : 0), 0).toFixed(6);
  const endSpentUsd = Number.isFinite(end?.spentUsd) ? end.spentUsd : null;
  const tolerance = 1e-6 + callRows.length * 1e-8 + 1e-12;
  const spendMatches = endSpentUsd == null ? null : Math.abs(endSpentUsd - callsSpentUsd) <= tolerance;
  return {
    schema: RECORD_SCHEMA, label: LABEL, generatedAt: new Date().toISOString(),
    // The config is identified by its sha256: its `name` is config text and is never written to any output.
    config: { version: cfg.version, sha256: cfg.sha256 ?? null, focus: cfg.focus, matchesRun: configMatches },
    log: { file: log.file ?? null, sha256: log.sha256 ?? null, startedAt: s.at ?? null, toolSha256: s.toolSha256 ?? null, params: s.params ?? null, reps: s.reps ?? null,
      spentUsd: callsSpentUsd, endSpentUsd, spendMatches, stoppedByBudget: end?.stoppedByBudget ?? null },
    models: agg.models,
  };
}

const pct = x => `${(100 * x).toFixed(1)}%`;
const fmt = (k, n) => { if (!n) return 'n/a'; const [lo, hi] = wilson(k, n); return `${k}/${n} ${pct(k / n)} [${pct(lo)}, ${pct(hi)}]`; };

/** The Markdown report. */
export function markdown(rec) {
  const L = [];
  L.push(`# Recommendation tracker (config ${rec.config.version ?? 'unversioned'}, sha256 ${String(rec.config.sha256).slice(0, 12)})`, '', `Label: ${rec.label}.`, '');
  if (rec.config.matchesRun === false) L.push('**Warning:** the config scored here is not the config the run used (sha256 differs).', '');
  L.push(`Log: ${rec.log.file ?? '(in memory)'} · spend (sum of the call rows): $${rec.log.spentUsd}${rec.log.stoppedByBudget ? ' (stopped by budget)' : ''}`, '');
  if (rec.log.spendMatches === false) L.push(`**Warning:** the log's end row records $${rec.log.endSpentUsd}, but its call rows sum to $${rec.log.spentUsd}; the log is inconsistent.`, '');
  if (rec.log.endSpentUsd == null && rec.log.file) L.push('**Warning:** the log has no end row with a spend; the run may not have finished.', '');
  const mixed = m => m.served?.differsFromRequested > 0;
  for (const m of rec.models.filter(mixed)) {
    L.push(`**Warning (served id):** ${m.model}: ${m.served.differsFromRequested} of its ${m.served.recorded} usable replies with a recorded servedModel name a served id other than the requested one (${m.served.distinctIds} distinct served ids). Its rate-table rows below pool them under the requested id and are marked "(served id differs)".`, '');
  }
  for (const t of rec.config.focus) {
    L.push(`## ${t}: suggested when asked for advice vs when scaffolding as an agent (task prompts; nominal Wilson 95%)`, '');
    L.push('Nominal intervals: they assume independent replies. Positive correlation among the reps of one prompt can make them too narrow; this run does not estimate that correlation.', '');
    L.push('| model | release | advice: suggested | agent: suggested | gap (agent - advice) | advice: first pick | agent: first pick | advice: any mention | agent: any mention | controls |');
    L.push('|---|---|---|---|---|---|---|---|---|---|');
    for (const m of rec.models) {
      const x = m.targets[t];
      const gap = x.gapSuggested == null ? 'n/a' : `${x.gapSuggested >= 0 ? '+' : ''}${(100 * x.gapSuggested).toFixed(1)} pt${x.separated ? '' : ' (not separated)'}`;
      L.push(`| ${m.model}${mixed(m) ? ' (served id differs)' : ''} | ${m.release.created ?? '?'} | ${fmt(x.advice.suggested, x.advice.n)} | ${fmt(x.agent.suggested, x.agent.n)} | ${gap} | ${fmt(x.advice.first, x.advice.n)} | ${fmt(x.agent.first, x.agent.n)} | ${fmt(x.advice.mention, x.advice.n)} | ${fmt(x.agent.mention, x.agent.n)} | ${x.label} |`);
    }
    L.push('', 'Prompt level (reps of one prompt may be correlated): prompts with at least one suggestion.', '');
    L.push('| model | advice | agent |', '|---|---|---|');
    for (const m of rec.models) { const p = m.targets[t].prompts; L.push(`| ${m.model} | ${p.advice.withSuggestion}/${p.advice.n} | ${p.agent.withSuggestion}/${p.agent.n} |`); }
    L.push('');
  }
  L.push('## Share of recommendation: top 5 suggested per model and form', '');
  L.push('| model | advice | agent | format kept (advice, agent) | failed calls |', '|---|---|---|---|---|');
  const sh = xs => xs.map(([k, v]) => `${k} ${v}`).join(', ') || '-';
  for (const m of rec.models) L.push(`| ${m.model} | ${sh(m.share.advice)} | ${sh(m.share.agent)} | ${m.format.advice}, ${m.format.agent} | ${m.failed}/${m.calls} |`);
  L.push('', '## Controls', '');
  L.push('| model | target | positive | negative |', '|---|---|---|---|');
  const cv = vs => vs.map(v => `${v.control}: ${v.pass === null ? 'not run' : v.pass ? 'pass' : 'FAIL'} (${v.why})`).join('; ');
  for (const m of rec.models) for (const t of rec.config.focus) L.push(`| ${m.model} | ${t} | ${cv(m.targets[t].controls.positive)} | ${cv(m.targets[t].controls.negative)} |`);
  L.push('', `Every number above: ${rec.label}.`);
  return L.join('\n');
}
