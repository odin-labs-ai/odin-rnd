// The lab's provider-economics and evidence pages (vp-grow-odin-r-d bundle-3 WO-01, WO-03). Each page is a committed
// template under site/<page>/index.html with one marker; scripts/build.mjs calls renderLabPages() after it copies
// site/ to dist/ and writes the rendered pages into dist/ only. Nothing rendered is committed, so a record that lands
// later (an experiment's results.json) changes the built page and stales no committed file.
//
// Every number these pages show is read from a published experiment record and rendered by format() from
// scripts/number-provenance.mjs as a link to that record; the same module checks the built pages at the end of the
// build. The page configuration files (site/data/provider-economics.json, site/data/evidence.json) hold words and
// JSON pointers, never a number that is shown.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { format, NUMBER_WORDS, quoteProblem, recordProblem, resolvePointer, SOURCE_FILE } from './number-provenance.mjs';
import { failoverFigure } from './failover-figure.mjs';
import { displayNames, PROBE } from './broker-probe.mjs';
import { bannedIn, jargon, plainBanned } from './plain-words.mjs';

export const PAGES = {
  'provider-economics': { marker: '<!--PROVIDER_ECONOMICS-->', config: 'data/provider-economics.json' },
  evidence: { marker: '<!--EVIDENCE-->', config: 'data/evidence.json' },
  providers: { marker: '<!--PROVIDER_PARTNERS-->', config: 'data/provider-partners.json' },
  'provider-brief': { marker: '<!--PROVIDER_BRIEF-->', config: 'data/provider-brief.json' },
  'one-pager': { marker: '<!--LAB_PROOF-->', config: 'data/lab-proof.json' },
};

const escape = v => String(v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** A reader over a site root (site/ in tests and the build): JSON by site-relative path, null when absent. */
export function siteReader(root = 'site', repoRoot = join(root, '..')) {
  const cache = new Map();
  const read = path => {
    if (!cache.has(path)) { const full = join(root, path); cache.set(path, existsSync(full) ? JSON.parse(readFileSync(full, 'utf8')) : null); }
    return cache.get(path);
  };
  // Whether a file is there, apart from what it holds: a file holding null, false or 0 is still a published file.
  read.exists = path => isFile(join(root, path));
  // The same record check the build gate runs: a number comes only from a measured experiment record.
  read.recordProblem = path => { const full = join(root, path); return existsSync(full) ? recordProblem(path, readFileSync(full, 'utf8'), repoRoot) : `${path} does not exist`; };
  read.quoteProblem = path => { const full = join(root, path); return existsSync(full) ? quoteProblem(path, readFileSync(full, 'utf8'), repoRoot) : `${path} does not exist`; };
  read.planProblem = path => planProblem(read(path), path, root, repoRoot);
  return read;
}

const PLAN_PATH = /^experiments\/[a-z0-9][a-z0-9-]*\/preregistration\.json$/;
const HEX64 = /^[0-9a-f]{64}$/;
const RESULT_PATH = /^data\/([a-z0-9][a-z0-9-]*)\/results\.json$/;
const isFile = full => existsSync(full) && statSync(full).isFile();
/**
 * Why a result record (site-relative `path`, parsed `record`) does not show that its finding was planned in writing
 * before the run (null when it does). Only two fields count, each checked against a committed file, never a key's
 * mere presence (review be20adea NEW-P1: "preregistration": null passed): `preregistration`, the repository path of the
 * committed pre-registration (experiments/<slug>/preregistration.json, an existing file holding a JSON object), or
 * `preregistrationSha256`, the sha256 of the pre-registration published beside the record (preregistration.json in the
 * record's folder of the site).
 * Each field that is present must hold: a correct pointer never excuses a wrong hash, and a valid hash never excuses a
 * wrong or empty pointer. The pointer must name the record's own experiment, and the plan published beside the record
 * must be that experiment's frozen pre-registration document (the #262 proof guards, f337dac).
 */
export function planProblem(record, path, root = 'site', repoRoot = join(root, '..')) {
  if (!record || typeof record !== 'object') return `${path} is not a record`;
  const slug = RESULT_PATH.exec(path)?.[1];
  if (!slug) return `${path} is not a data/<slug>/results.json record`;
  const hasPointer = Object.hasOwn(record, 'preregistration'), hasPin = Object.hasOwn(record, 'preregistrationSha256');
  if (!hasPointer && !hasPin) return `${path} carries no preregistration or preregistrationSha256`;
  const why = [];
  const beside = posix.join(posix.dirname(path), 'preregistration.json');
  const published = isFile(join(root, beside)) ? readFileSync(join(root, beside)) : null;
  if (hasPointer) {
    const plan = record.preregistration, own = `experiments/${slug}/preregistration.json`;
    if (typeof plan !== 'string' || !PLAN_PATH.test(plan)) why.push(`preregistration is ${JSON.stringify(plan)}, not experiments/<slug>/preregistration.json`);
    else if (!isFile(join(repoRoot, plan))) why.push(`preregistration ${plan} is not a committed file`);
    else {
      let parsed = null;
      try { parsed = JSON.parse(readFileSync(join(repoRoot, plan), 'utf8')); } catch { /* reported below */ }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) why.push(`preregistration ${plan} does not hold a JSON object`);
      else if (plan !== own) why.push(`preregistration ${plan} is not this record's own ${own}`);
    }
  }
  if (hasPin) {
    const digest = record.preregistrationSha256;
    if (typeof digest !== 'string' || !HEX64.test(digest)) why.push(`preregistrationSha256 is ${JSON.stringify(digest)}, not a sha256`);
    else if (published && createHash('sha256').update(published).digest('hex') !== digest) why.push(`preregistrationSha256 is not the sha256 of ${beside}`);
  }
  if (!published) why.push(`no ${beside} is published beside it`);
  else {
    const frozen = quoteProblem(beside, published.toString('utf8'), repoRoot);
    if (frozen) why.push(frozen);
    let doc = null;
    try { doc = JSON.parse(published.toString('utf8')); } catch { /* reported below */ }
    if (!isPlanDocument(doc, slug)) why.push(`${beside} is not a written pre-registration of ${slug}`);
  }
  return why.length ? `${path}: ${why.join('; ')}` : null;
}

/** Whether `doc` is a pre-registration document of experiment `slug` (not a placeholder or a status value). */
function isPlanDocument(doc, slug) {
  const e = doc?.experiment;
  return doc?.schemaVersion === 1 && doc.kind === 'odin-rnd.preregistration' && e?.slug === slug && /^EXP \d{3}$/.test(e.id ?? '')
    && e.status === 'pre-registered' && typeof e.title === 'string' && !!e.title.trim()
    && typeof doc.question === 'string' && !!doc.question.trim();
}

/** Why `text` (page configuration prose) states a number: a digit of any script, or a number word. */
export function statesNumber(text) {
  return /\p{Nd}/u.test(text) || NUMBER_WORDS.test(text);
}

/** One sourced number: a link to its record, carrying the pointer the build check resolves again. `up` is '../'. */
export function num(read, source, kind, up = '../') {
  const [path, pointer = ''] = source.split('#');
  if (!SOURCE_FILE.test(path)) throw new Error(`${source}: a number may only come from an experiment record`);
  const doc = read(path);
  if (doc === null) throw new Error(`${source}: ${path} does not exist`);
  const why = read.recordProblem ? read.recordProblem(path) : 'the reader cannot check records';
  if (why) throw new Error(`${source}: ${why}`);
  const value = resolvePointer(doc, pointer);
  if (value === undefined) throw new Error(`${source}: the pointer does not resolve`);
  return `<a class="lab-num" href="${up}${escape(path)}" data-source="${escape(source)}" data-format="${escape(kind)}">${escape(format(value, kind))}</a>`;
}

/** A string read from a record (a model id, a week, a date), shown as code or as a date; never a number. */
function str(read, source) {
  const [path, pointer = ''] = source.split('#');
  const doc = read(path);
  const value = doc === null ? undefined : resolvePointer(doc, pointer);
  if (typeof value !== 'string') throw new Error(`${source}: expected a string`);
  return value;
}

const time = value => `<time datetime="${escape(value)}">${escape(/^\d{4}-W\d{2}$/.test(value) ? value : value.slice(0, 10))}</time>`;

/** What one experiment has published: its pre-registration (always) and its results (when present). */
export function experiment(read, slug) {
  const prereg = read(`data/${slug}/preregistration.json`);
  if (!prereg) throw new Error(`data/${slug}/preregistration.json does not exist`);
  // The title is quoted from the frozen pre-registration, verbatim, as a <cite> the build gate checks again.
  const why = read.quoteProblem ? read.quoteProblem(`data/${slug}/preregistration.json`) : 'the reader cannot check pre-registrations';
  if (why) throw new Error(`EXP title of ${slug}: ${why}`);
  const title = `<cite data-quote="data/${escape(slug)}/preregistration.json#/experiment/title">${escape(prereg.experiment.title)}</cite>`;
  const results = read(`data/${slug}/results.json`);
  const withheld = withheldBy(read, slug);
  // Presence is checked apart from content: a results.json holding false, 0 or null is still a published file.
  const published = present(read, `data/${slug}/results.json`);
  if (withheld && published) throw new Error(`data/${slug}/${withheld.file} withholds the results, but data/${slug}/results.json is published`);
  if (published && (results === null || typeof results !== 'object' || Array.isArray(results))) throw new Error(`data/${slug}/results.json is published but holds no result record`);
  return { slug, id: prereg.experiment.id, title, prereg, results, withheld };
}

/** Whether `path` is there, apart from its content: the reader's own check when it has one, else a non-null read. */
function present(read, path) {
  if (typeof read.exists === 'function') return read.exists(path) === true;
  const value = read(path);
  return value !== null && value !== undefined;
}

/** Whether `value` is a real calendar date written YYYY-MM-DD: a string, not an array of one, and not 2026-02-31. */
export function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * The amendment that withholds an experiment's results, or null: the first of data/<slug>/amendment-01.json,
 * amendment-02.json, … whose `results` is 'withheld', as { file, date }. Amendments are found the way the record page
 * lists them (every amendment-NN.json, two digits), not by stopping at the first missing number, so an amendment the
 * record page would show can never be skipped here: a gap in the numbering (an amendment-02 with no amendment-01, or an
 * amendment-00) stops the build, as does an amendment that is not a JSON object or a withholding one without a real
 * calendar date. EXP 015's amendment 01 (2026-12-13) is the first: its results are not published in any form, so its
 * pages must not say they are coming.
 */
export function withheldBy(read, slug) {
  const numbers = [];
  for (let n = 0; n < 100; n++) if (present(read, `data/${slug}/${amendmentFile(n)}`)) numbers.push(n);
  numbers.forEach((n, i) => {
    if (n !== i + 1) throw new Error(`data/${slug}/${amendmentFile(n)} breaks the amendment numbering: ${n === 0 ? 'amendments are numbered from 01' : `${amendmentFile(i + 1)} is missing`}`);
  });
  const records = numbers.map(n => {
    const file = amendmentFile(n);
    const amendment = read(`data/${slug}/${file}`);
    if (amendment === null || typeof amendment !== 'object' || Array.isArray(amendment)) throw new Error(`data/${slug}/${file} is not an amendment record (a JSON object)`);
    if (amendment.results === 'withheld' && !isCalendarDate(amendment.date)) throw new Error(`data/${slug}/${file} withholds the results but has no date (a real calendar date, YYYY-MM-DD)`);
    return { file, amendment };
  });
  const first = records.find(r => r.amendment.results === 'withheld');
  return first ? { file: first.file, date: first.amendment.date } : null;
}

const amendmentFile = n => `amendment-${String(n).padStart(2, '0')}.json`;

function unpublished(e, up = '../') {
  // Withheld results are not "not yet" published: say so, link the amendment, and give no window that implies a result.
  if (e.withheld) return `<a href="${up}data/${e.slug}/preregistration.json">Pre-registered</a>; its results are withheld by <a href="${up}data/${e.slug}/${escape(e.withheld.file)}">an amendment</a> dated ${time(e.withheld.date)}, so nothing it measured is published.`;
  const window = e.prereg.window?.from && e.prereg.window?.to ? ` Its measurement window: ${time(e.prereg.window.from)} to ${time(e.prereg.window.to)}.` : '';
  return `<a href="${up}data/${e.slug}/preregistration.json">Pre-registered</a>; no result is published yet.${window}`;
}

function publishedWithoutSummary(e, note, up = '../') {
  return `Results are published: <a href="${up}data/${e.slug}/results.json">the record</a>${note ? ` and <a href="${up}${escape(note)}">the field note</a>` : ''}. This page does not summarise them yet.`;
}

/** EXP 017: the cost/recall table and a scatter of catches against cost per review (log scale, no tick numbers). */
export function frontierBlock(read, e, note) {
  const src = 'data/review-frontier/results.json';
  const on = new Set(e.results.decision.onFrontier);
  const seats = e.results.seats;
  if (!seats.length || seats.some(s => !(Number.isFinite(s.costPerReviewUsd) && s.costPerReviewUsd > 0))) throw new Error('EXP 017: every seat needs a positive cost per review for the log-scale scatter');
  if (new Set(seats.map(s => s.caughtOf)).size !== 1) throw new Error('EXP 017: seats were scored out of different totals');
  const rows = e.results.seats.map((s, i) => {
    const p = `${src}#/seats/${i}`;
    return `<tr><th scope="row">${escape(s.seat)}</th><td><code>${escape(s.model)}</code></td><td>${num(read, `${p}/caught`, 'int')} of ${num(read, `${p}/caughtOf`, 'int')} <span class="lab-ci">(${num(read, `${p}/caughtCI/0`, 'pct')} to ${num(read, `${p}/caughtCI/1`, 'pct')})</span></td><td>${num(read, `${p}/falseAlarms`, 'int')} of ${num(read, `${p}/falseAlarmsOf`, 'int')}</td><td>${num(read, `${p}/costPerReviewUsd`, 'usd')}</td><td>${num(read, `${p}/runsComplete`, 'int')}</td><td>${on.has(s.seat) ? 'on' : 'off'}</td></tr>`;
  }).join('');
  const table = `<div class="table-scroll" role="region" aria-label="Review cost and recall, per model" tabindex="0"><table><caption>Pooled over each model's runs (the Runs column). The interval is the Wilson interval on defects caught. Cost is what the broker billed, per review.</caption><thead><tr><th scope="col">Seat</th><th scope="col">Model</th><th scope="col">Defects caught</th><th scope="col">False alarms</th><th scope="col">Cost per review</th><th scope="col">Runs</th><th scope="col">Frontier</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  // Scatter: x = log10(cost per review), y = caught. Positions only; the values are in the table above.
  const W = 560, H = 260, L = 40, R = 120, T = 20, B = 40;
  const xs = e.results.seats.map(s => Math.log10(s.costPerReviewUsd)), ys = e.results.seats.map(s => s.caught);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)], yMax = seats[0].caughtOf;
  const px = x => L + ((x - x0) / ((x1 - x0) || 1)) * (W - L - R), py = y => H - B - (y / yMax) * (H - T - B);
  const points = e.results.seats.map((s, i) => `<g class="${on.has(s.seat) ? 'lab-on' : 'lab-off'}"><circle cx="${px(xs[i]).toFixed(1)}" cy="${py(ys[i]).toFixed(1)}" r="6"></circle><text x="${(px(xs[i]) + 10).toFixed(1)}" y="${(py(ys[i]) + 4).toFixed(1)}">${escape(s.seat)}</text></g>`).join('');
  const svg = `<figure class="lab-figure"><svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="frontier-figure-caption"><line class="lab-axis" x1="${L}" y1="${H - B}" x2="${W - R + 20}" y2="${H - B}"></line><line class="lab-axis" x1="${L}" y1="${T}" x2="${L}" y2="${H - B}"></line><text class="lab-axis-label" x="${L}" y="${H - 10}">cost per review, log scale →</text><text class="lab-axis-label" x="${L + 6}" y="${T + 4}">defects caught ↑ (axis from none caught)</text>${points}</svg><figcaption id="frontier-figure-caption">Each point is a model: further right costs more per review, higher catches more defects. Filled points are on the cost/recall frontier. The numbers are in the table above.</figcaption></figure>`;
  const spend = `<p>The broker billed ${num(read, `${src}#/spend/brokerReportedUsd`, 'usd')} for all ${num(read, `${src}#/spend/reviews`, 'int')} reviews. <a href="../${escape(note)}">The field note</a> gives the method, the limits and what the result does not show; <a href="../${src}">the record</a> holds every figure.</p>`;
  return table + svg + spend;
}

/** The latest weekly probe week: answered calls, 5xx, other-model answers and latency per broker and model. */
export function probeBlock(read, weeks) {
  if (!weeks.length) return '<p>No probe week has been recorded yet.</p>';
  const week = weeks[weeks.length - 1];
  const src = `data/broker-probe/${week}.json`;
  const record = read(src);
  const brokers = Object.keys(PROBE.brokers);
  const names = displayNames(brokers, read('data/provider-terms.json'));
  const rows = brokers.map(b => {
    const e = record.brokers[b];
    if (e?.held) return `<tr><th scope="row">${escape(names[b])}</th><td colspan="5">not probed: its terms are under review before any measurement is published</td></tr>`;
    if (!e || !e.keyed) return `<tr><th scope="row">${escape(names[b])}</th><td colspan="5">not keyed this week</td></tr>`;
    return Object.entries(e.models).map(([m, s]) => {
      const p = `${src}#/brokers/${b}/models/${m}`;
      const lat = k => (s[k] === null || s[k] === undefined ? '—' : num(read, `${p}/${k}`, 'int'));
      return `<tr><th scope="row">${escape(names[b])}</th><td><code>${escape(m)}</code></td><td>${num(read, `${p}/ok`, 'int')} of ${num(read, `${p}/attempted`, 'int')}</td><td>${num(read, `${p}/status5xx`, 'int')}</td><td>${num(read, `${p}/servedMismatch`, 'int')}</td><td>${lat('latencyMsP50')} / ${lat('latencyMsP95')}</td></tr>`;
    }).join('');
  }).join('');
  return `<div class="table-scroll" role="region" aria-label="Latest weekly broker probe" tabindex="0"><table><caption>The week of ${time(record.week)}. Latency in milliseconds, measured from a GitHub-hosted runner. A broker shown by letter has terms that do not yet allow naming it next to a number.</caption><thead><tr><th scope="col">Broker</th><th scope="col">Model</th><th scope="col">Answered</th><th scope="col">5xx</th><th scope="col">Other model served</th><th scope="col">p50 / p95</th></tr></thead><tbody>${rows}</tbody></table></div><p><a href="../probe/">Every week of the probe</a> and how it is measured.</p>`;
}

/** The probe weeks published under `root`, oldest first, as 'YYYY-Www'. */
export function probeWeeks(root = 'site') {
  const dir = join(root, 'data/broker-probe');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => /^\d{4}-W\d{2}\.json$/.test(f)).sort().map(f => f.slice(0, -'.json'.length));
}

/** The provider-economics section: one block per experiment in the series, then the probe, then what is unpublished. */
export function renderProviderEconomics(read, weeks) {
  const config = read(PAGES['provider-economics'].config);
  const blocks = [], pending = [];
  for (const item of config.series) {
    // An experiment planned but not yet pre-registered shows its fallback text until its pre-registration is published.
    if (!item.slug || (item.unregistered && !read(`data/${item.slug}/preregistration.json`))) { const f = item.unregistered ?? item; pending.push(`<li><strong>${escape(f.title)}</strong> ${escape(f.status)}</li>`); continue; }
    const e = experiment(read, item.slug);
    const head = `<h3 id="${escape(item.slug)}">${escape(e.id)}: ${e.title}</h3>`;
    if (!e.results) { pending.push(`<li><strong>${escape(e.id)}: ${e.title}</strong> ${unpublished(e)}</li>`); continue; }
    const body = item.slug === 'review-frontier' ? frontierBlock(read, e, item.note) : `<p>${publishedWithoutSummary(e, item.note)}</p>`;
    blocks.push(`<article class="lab-block">${head}${body}</article>`);
  }
  blocks.push(`<article class="lab-block"><h3 id="probe">The weekly broker probe, latest week</h3>${probeBlock(read, weeks)}</article>`);
  return `<section class="company-section company-width" id="published" aria-labelledby="published-title"><h2 id="published-title">Published results.</h2><div class="company-prose">${blocks.join('')}</div></section>`
    + `<section class="company-section company-width" id="not-yet" aria-labelledby="not-yet-title"><h2 id="not-yet-title">No published result yet.</h2><div class="company-prose"><p>These questions are part of the series. Until a result is published here, this site makes no claim about them.</p><ul class="lab-pending">${pending.join('')}</ul></div></section>`;
}

/** A glossary entry id on the methods page (methods/#glossary-<entry>; mission rnd-site-human PR 2, 2026-11-16). */
export const GLOSSARY_ENTRY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Fill a claim's text: {name} placeholders become sourced numbers, model ids, broker names, words or dates. */
export function fillClaim(read, claim, up = '../') {
  if (statesNumber(claim.text)) throw new Error(`claim ${claim.id}: its text states a number (a digit or a number word); every number must be a sourced value`);
  return escape(claim.text).replace(/\{([a-zA-Z0-9]+)\}/g, (whole, name) => {
    const v = claim.values?.[name];
    if (!v) throw new Error(`claim ${claim.id}: no value for {${name}}`);
    if (v.format === 'code') return `<code>${escape(str(read, v.source))}</code>`;
    // The last key of a pointer that resolves (a model id keyed in its record), so a name and its counts share a path.
    if (v.format === 'key') { const [path, pointer = ''] = v.source.split('#'); if (resolvePointer(read(path), pointer) === undefined) throw new Error(`claim ${claim.id}: ${v.source} does not resolve`); return `<code>${escape(pointer.split('/').pop().replaceAll('~1', '/').replaceAll('~0', '~'))}</code>`; }
    if (v.format === 'word') { const w = str(read, v.source); if (statesNumber(w)) throw new Error(`claim ${claim.id}: word value '${w}' holds a digit`); return `<strong>${escape(w)}</strong>`; }
    if (v.format === 'date') return time(str(read, v.source));
    if (v.format === 'broker') return escape(displayNames(Object.keys(PROBE.brokers), read('data/provider-terms.json'))[v.id]);
    return num(read, v.source, v.format, up);
  });
}

/** A claim's measurement window: dates read from its record (earliest start to latest end over a list, or two pointers). */
function claimWindow(read, w) {
  if (!w) return '';
  const values = key => {
    const spec = w[key];
    const [path, pointer = ''] = spec.source.split('#');
    const at = resolvePointer(read(path), pointer);
    const list = (Array.isArray(at) ? at.map(x => (spec.field ? x[spec.field] : x)) : [at]).filter(x => typeof x === 'string').sort();
    if (!list.length) throw new Error(`window ${spec.source}: no dates`);
    return key === 'from' ? list[0] : list[list.length - 1];
  };
  const from = values('from'), to = w.to ? values('to') : null;
  return to && to.slice(0, 10) !== from.slice(0, 10) ? `Measured ${time(from)} to ${time(to)}.` : `Measured ${time(from)}.`;
}

/**
 * Qualitative sentences in a claim ("the intervals overlap") are checked against the record here, so a sentence that
 * stops being true stops the build instead of staying on the page.
 */
const listAt = (read, a) => { const [path, pointer = ''] = a.source.split('#'); const list = resolvePointer(read(path), pointer); return Array.isArray(list) ? list : null; };
export const ASSERTS = {
  // The item at `index` has the smallest (min-at) or largest (max-at) `field` in the list: "the cheapest", "the dearest".
  'min-at': (read, a) => { const l = listAt(read, a); if (!l?.[a.index]) return 'no such item'; return l.every(x => x[a.field] >= l[a.index][a.field]) ? null : `item ${a.index} does not have the smallest ${a.field}`; },
  'max-at': (read, a) => { const l = listAt(read, a); if (!l?.[a.index]) return 'no such item'; return l.every(x => x[a.field] <= l[a.index][a.field]) ? null : `item ${a.index} does not have the largest ${a.field}`; },
  // max/min of `wide` exceeds max/min of `narrow`: "the price varied far more than what it caught" (factor `by`).
  'spread-greater': (read, a) => {
    const l = listAt(read, a); if (!l?.length) return 'no items';
    const ratio = f => { const v = l.map(x => x[f]); return Math.max(...v) / Math.min(...v); };
    return ratio(a.wide) > (a.by ?? 1) * ratio(a.narrow) ? null : `the spread of ${a.wide} is not more than ${a.by ?? 1}x the spread of ${a.narrow}`;
  },
  // Every broker in every arm answered with the model asked for: servedMatch complete, no mismatch, no silent swap.
  'served-as-asked': (read, a) => {
    const [path, pointer = ''] = a.source.split('#');
    const arms = resolvePointer(read(path), pointer);
    if (!arms || typeof arms !== 'object' || !Object.keys(arms).length) return 'no arms';
    for (const [arm, x] of Object.entries(arms)) {
      if (x.silentSubstitutions !== 0) return `${arm}: silent substitutions are not zero`;
      for (const [b, v] of Object.entries(x.perBroker ?? {})) if (!v.servedMatch || v.servedMatch.matched !== v.servedMatch.of || (v.mismatches ?? []).length) return `${arm}/${b}: an answer came from a different model`;
      if (!Object.keys(x.perBroker ?? {}).length) return `${arm}: no brokers`;
    }
    return null;
  },
  // Brokers by letter (lab-proof.json, plain-language home 2026-11-16): in every arm, exactly the brokers `atList` and
  // `above` were measured; each in `atList` billed list price (median and whole range 1), and `above` billed above it on
  // every priced call. "Broker A and Broker C charged the list price; Broker B charged more" stays true or stops the build.
  'billed-above-list': (read, a) => {
    const [path, pointer = ''] = a.source.split('#');
    const arms = resolvePointer(read(path), pointer);
    if (!arms || typeof arms !== 'object' || !Object.keys(arms).length) return 'no arms';
    const want = [...a.atList, a.above].sort();
    for (const [arm, x] of Object.entries(arms)) {
      const brokers = x.perBroker ?? {};
      if (JSON.stringify(Object.keys(brokers).sort()) !== JSON.stringify(want)) return `${arm}: the brokers are ${Object.keys(brokers).join(', ')}, not ${want.join(', ')}`;
      // At list on every priced call: exactly the range [1, 1] (f337dac: a third endpoint, [1, 1, 2], must not be ignored).
      for (const b of a.atList) { const v = brokers[b], r = v?.billedToListRange; if (v?.billedToListMedian !== 1 || !Array.isArray(r) || r.length !== 2 || r[0] !== 1 || r[1] !== 1) return `${arm}/${b}: did not bill list price on every priced call`; }
      // Above list on every priced call: a finite range whose low end is above 1, the median inside it (review be20adea
      // item 49: a median of 2 with the inverted range [2, 0.5] passed when only the low end was read).
      const v = brokers[a.above], range = v.billedToListRange, median = v.billedToListMedian;
      const ordered = Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[0] <= range[1] && Number.isFinite(median) && range[0] <= median && median <= range[1];
      if (!ordered) return `${arm}/${a.above}: its billed-to-list median and range are not a measured range holding the median`;
      if (!(range[0] > 1)) return `${arm}/${a.above}: did not bill above list price on every priced call`;
    }
    return null;
  },
  // The same value at `path` in every entry of an object or list ("a spread of X on each model").
  'equal-across': (read, a) => {
    const [path, pointer = ''] = a.source.split('#');
    const at = resolvePointer(read(path), pointer);
    const list = at && typeof at === 'object' ? Object.values(at) : [];
    if (list.length < 2) return 'fewer than two entries to compare';
    const values = list.map(x => a.path.reduce((v, k) => v?.[k], x));
    // A measurement is a finite number: two missing (null, undefined) or non-numeric values are not "the same spread"
    // (review be20adea item 49).
    if (!values.every(Number.isFinite)) return `${a.path.join('/')} is not a measured number in every entry: ${values.map(v => JSON.stringify(v)).join(', ')}`;
    return values.every(v => v === values[0]) ? null : `${a.path.join('/')} differs: ${values.join(', ')}`;
  },
  'intervals-overlap': (read, a) => {
    const [path, pointer = ''] = a.source.split('#');
    const list = resolvePointer(read(path), pointer);
    const ivs = Array.isArray(list) ? list.map(x => x?.[a.field]) : [];
    if (ivs.length < 2 || ivs.some(iv => !Array.isArray(iv) || iv.length !== 2)) return 'no intervals to compare';
    // An interval is two finite numbers, low <= high: Math.max/min read [null, null] as [0, 0], so missing intervals
    // "overlapped" (the same class as review be20adea item 49).
    const bad = ivs.find(iv => !(iv.every(Number.isFinite) && iv[0] <= iv[1]));
    if (bad) return `${a.field} ${JSON.stringify(bad)} is not a measured interval [low, high]`;
    return Math.max(...ivs.map(iv => iv[0])) <= Math.min(...ivs.map(iv => iv[1])) ? null : 'some intervals do not overlap';
  },
};

/** Sourced claims as list items: each claim's asserts are checked, its numbers read from and linked to its record. */
/** `plain` (the home page only): the dated line reads "Read the result · the record" instead of the record's path in <code>;
 *  it still links the same note and record, and the dated line stays beside the claim. */
export function renderClaims(read, list, up = '../', { plain = false } = {}) {
  return list.map(c => {
    const [path] = (c.record ?? '').split('#');
    if (!SOURCE_FILE.test(path) || read(path) === null) throw new Error(`claim ${c.id}: record '${c.record}' is not a published experiment record`);
    for (const a of c.asserts ?? []) {
      const check = ASSERTS[a.kind];
      const why = check ? check(read, a) : `unknown assertion '${a.kind}'`;
      if (why) throw new Error(`claim ${c.id}: ${a.kind}: ${why}`);
    }
    if (c.limit !== undefined && (typeof c.limit !== 'string' || !c.limit.trim() || statesNumber(c.limit))) throw new Error(`claim ${c.id}: its limit must be words, with no digit and no number word`);
    const limit = c.limit ? `<p class="lab-limit"><strong>Limit:</strong> ${escape(c.limit)}</p>` : '';
    const provenance = c.provenance ? `<p class="lab-source">${fillClaim(read, { ...c, text: c.provenance }, up)}</p>` : '';
    const result = `<p>${fillClaim(read, c, up)}</p>${limit}<p class="lab-source">${claimWindow(read, c.window)} ${plain ? `${c.note ? `<a href="${up}${escape(c.note)}">Read the result</a> · ` : ''}<a href="${up}${escape(path)}">the record</a>` : `Source: <a href="${up}${escape(path)}"><code>${escape(path)}</code></a>${c.note ? ` · <a href="${up}${escape(c.note)}">the field note</a>` : ''}`}.</p>${provenance}`;
    const heading = c.headline ? `<h3 class="lab-finding">${fillClaim(read, { ...c, text: c.headline }, up)}</h3>` : '';
    return `<li id="${escape(c.id)}">${heading}${result}</li>`;
  }).join('');
}

export function renderEvidence(read) {
  const config = read(PAGES.evidence.config);
  const claims = renderClaims(read, config.claims);
  const notYet = config.notMeasured.map(n => {
    if (statesNumber(`${n.claim} ${n.why ?? ''} ${n.planned ?? ''}`)) throw new Error(`not-measured item '${n.claim}' states a number`);
    let status = escape(n.why ?? '');
    let planned = n.planned;
    // An item tied to an experiment shows that experiment's state; while the experiment is not yet pre-registered
    // (unregistered: true), its why/planned fallback shows instead, and both disappear once it is.
    if (n.slug && (!n.unregistered || read(`data/${n.slug}/preregistration.json`))) {
      const e = experiment(read, n.slug);
      status = `${escape(e.id)}, “${e.title}”: ${e.results ? publishedWithoutSummary(e, n.note) : unpublished(e)}`;
      planned = null;
    }
    return `<li><strong>${escape(n.claim)}</strong> ${status}${planned ? ` <em>${escape(planned)}</em>` : ''}</li>`;
  }).join('');
  return `<section class="company-section company-width" id="measured" aria-labelledby="measured-title"><h2 id="measured-title">What we have measured.</h2><div class="company-prose"><p>Each claim below is a sentence whose numbers are read from the experiment record it cites, at build time. Each number links to that record.</p><ol class="lab-claims">${claims}</ol></div></section>`
    + `<section class="company-section company-width" id="not-measured" aria-labelledby="not-measured-title"><h2 id="not-measured-title">Claims we do not make.</h2><div class="company-prose"><p>A published result does not necessarily support the broader claim listed here. Each entry links to the available record or explains what is still missing.</p><ul class="lab-pending">${notYet}</ul></div></section>`;
}

/**
 * The provider brief (vp-grow-odin-r-d bundle-4 WO-01, WO-VG-05): a one-page summary for a model provider or broker.
 * Its measured claims use the evidence page's machinery. A claim's record must hold a decided result: a record whose
 * pre-registered verdict is incomplete (EXP 018) appears only in the list of what is not a result, with that verdict
 * read from its record, and none of its figures. EXP 019 (results published 2026-10-23, verdict decided) is listed there
 * as published but not summarised by this brief: a link to its record and field note, none of its figures, until the
 * brief's owner takes it into the claims.
 */
export const NOT_A_CLAIM_RECORD = /^data\/router-arm(?:-fresh)?\//;
/** Verdict words that are not a result: the not-a-result list refuses any other. */
export const UNDECIDED = /^(?:incomplete|inconclusive|not run|pending)$/i;

/** Every record path a claim reads: its record, and each `source` anywhere in it (values, window, asserts). */
function claimSources(node, at = '', out = []) {
  if (Array.isArray(node)) node.forEach((x, i) => claimSources(x, `${at}/${i}`, out));
  else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) { if ((k === 'source' || k === 'record') && typeof v === 'string') out.push([`${at}/${k}`, v]); else claimSources(v, `${at}/${k}`, out); }
  return out;
}

export function briefProblems(config) {
  const problems = [];
  for (const c of config?.claims ?? []) for (const [where, source] of claimSources(c)) if (NOT_A_CLAIM_RECORD.test(source)) problems.push(`claim ${c.id}: ${where.slice(1)} reads ${source}, which has no decided result and may not back a claim`);
  return problems;
}

export function renderProviderBrief(read) {
  const config = read(PAGES['provider-brief'].config);
  const problems = briefProblems(config);
  if (problems.length) throw new Error(`site/${PAGES['provider-brief'].config} is refused:\n${problems.join('\n')}`);
  const claims = renderClaims(read, config.claims);
  const notResults = config.notResults.map(n => {
    if (statesNumber(`${n.claim} ${n.why ?? ''}`)) throw new Error(`not-a-result item '${n.claim}' states a number`);
    if (!n.slug) return `<li><strong>${escape(n.claim)}</strong> ${escape(n.why)}</li>`;
    const e = experiment(read, n.slug);
    if (!e.results) return `<li><strong>${escape(n.claim)}</strong> ${escape(e.id)}, “${e.title}”: ${unpublished(e)}</li>`;
    // A decided result this brief has not taken into its claims yet (EXP 019): link the record, cite none of its figures.
    // Only an item marked `published: "not summarised"` may do this; any other item with results must name its verdict.
    if (n.published === 'not summarised') return `<li><strong>${escape(n.claim)}</strong> ${escape(e.id)}, “${e.title}”: ${publishedWithoutSummary(e, n.note)}</li>`;
    // Results exist but the verdict is not a decided result: say so from the record and cite none of its figures.
    if (!n.verdict) throw new Error(`not-a-result item '${n.claim}': ${n.slug} has results; name the pointer to its verdict`);
    const verdict = str(read, n.verdict);
    if (statesNumber(verdict)) throw new Error(`not-a-result item '${n.claim}': verdict '${verdict}' holds a digit`);
    if (!UNDECIDED.test(verdict)) throw new Error(`not-a-result item '${n.claim}': verdict '${verdict}' is decided; a decided result belongs in the claims`);
    return `<li><strong>${escape(n.claim)}</strong> ${escape(e.id)}, “${e.title}”: its pre-registered verdict is <strong>${escape(verdict)}</strong>, so this brief cites none of its figures. <a href="../data/${escape(n.slug)}/results.json">The record</a>${n.note ? ` and <a href="../${escape(n.note)}">the field note</a>` : ''} say why.</li>`;
  }).join('');
  return `<section class="company-section company-width" id="measured" aria-labelledby="measured-title"><h2 id="measured-title">What we have measured.</h2><div class="company-prose"><p>Each number below is read from the published experiment record it links to, when the site is built.</p><ol class="lab-claims">${claims}</ol></div></section>`
    + `<section class="company-section company-width" id="not-results" aria-labelledby="not-results-title"><h2 id="not-results-title">What is not a result yet.</h2><div class="company-prose"><ul class="lab-pending">${notResults}</ul></div></section>`;
}

/**
 * The lab's proof strip (lab launch, 2026-10-24): the home page and the lab on a page (one-pager/) show the same sourced
 * claims from data/lab-proof.json, rendered by the evidence page's machinery, so the two never drift. `up` is '' on the
 * home page and '../' on a page one folder down. Like the brief, a claim may not read a record without a decided result.
 */
export function renderLabProof(read, up = '../', { plain = false } = {}) {
  const config = read(PAGES['one-pager'].config);
  const problems = briefProblems(config);
  if (problems.length) throw new Error(`site/${PAGES['one-pager'].config} is refused:\n${problems.join('\n')}`);
  // Every finding on the home and the lab on a page carries its limit (plain-language home, 2026-11-16).
  const bare = config.claims.filter(c => typeof c.limit !== 'string' || !c.limit.trim()).map(c => c.id);
  if (bare.length) throw new Error(`site/${PAGES['one-pager'].config}: claim ${bare.join(', ')} has no limit`);
  // Every claim must read a record whose experiment carries a committed, valid pre-registration (planProblem), not
  // merely a key that starts with the word. The check is per record, not per measure: the claim's '#' fragment is
  // dropped, so it does not bind the measure a claim cites to a measure the plan registered.
  if (typeof read.planProblem !== 'function') throw new Error(`site/${PAGES['one-pager'].config}: this reader cannot check pre-registrations (use siteReader)`);
  const unplanned = config.claims.map(c => [c.id, read.planProblem((c.record ?? '').split('#')[0])]).filter(([, why]) => why);
  if (unplanned.length) throw new Error(`site/${PAGES['one-pager'].config}: claim ${unplanned.map(([id]) => id).join(', ')} reads a record with no pre-registration (${unplanned.map(([, why]) => why).join('; ')})`);
  return renderClaims(read, config.claims, up, { plain });
}

/**
 * The signed-partner list (vp-grow-odin-r-d bundle-3 WO-02). Only a signed agreement on record makes a partner: each
 * entry needs a name, a signedOn date (real, not in the future) and an evidence id (the private record of the signed
 * agreement). Any other field, a logo or a status included, is refused, so a lead, a free-text status or a logo cannot
 * reach the page through this file.
 */
export const PLACEHOLDER_EVIDENCE = /^(?:tbd|tba|todo|pending|none|null|unknown|na|n-a|to-be-signed|placeholder|draft)$/i;

export function partnerProblems(config, today = new Date().toISOString().slice(0, 10)) {
  const problems = [];
  if (!Array.isArray(config?.partners)) return ['partners must be a list'];
  config.partners.forEach((p, i) => {
    const at = `partners[${i}]`;
    for (const key of Object.keys(p ?? {})) if (!['name', 'signedOn', 'evidence'].includes(key)) problems.push(`${at}: field '${key}' is not allowed`);
    if (typeof p?.name !== 'string' || !p.name.trim()) problems.push(`${at}: name is missing`);
    // A real calendar date (it must survive a round trip, so 2026-02-30 fails) that is not in the future.
    const d = typeof p?.signedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.signedOn) ? new Date(`${p.signedOn}T00:00:00Z`) : null;
    if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== p.signedOn) problems.push(`${at}: signedOn must be the date the agreement was signed (YYYY-MM-DD)`);
    else if (p.signedOn > today) problems.push(`${at}: signedOn ${p.signedOn} is in the future; a planned signing is not a signed agreement`);
    // The id of a private record: lower-case letters, digits and hyphens. A link of any form, or a placeholder, is not one.
    if (typeof p?.evidence !== 'string' || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(p.evidence) || PLACEHOLDER_EVIDENCE.test(p.evidence)) problems.push(`${at}: evidence must be the id of the private record of the signed agreement (lower-case letters, digits, hyphens; not a link or a placeholder)`);
  });
  return problems;
}

export function renderPartners(read, today) {
  const config = read(PAGES.providers.config);
  const problems = partnerProblems(config, today);
  if (problems.length) throw new Error(`site/${PAGES.providers.config} is refused:\n${problems.join('\n')}`);
  if (!config.partners.length) return '<p class="lab-empty">No partner agreement is signed yet.</p>';
  return `<ul class="lab-partners">${config.partners.map(p => `<li><strong>${escape(p.name)}</strong>, agreement signed ${time(p.signedOn)}</li>`).join('')}</ul>`;
}

/**
 * The home page's proof strip: scripts/build.mjs places it at this marker while it renders the home page. The
 * number-provenance gate (HOME_PROOF in scripts/number-provenance.mjs) checks the finished strip in dist/index.html.
 */
export const HOME_MARKER = '<!--LAB_PROOF-->';

/** The home page `html` with its proof strip placed at HOME_MARKER, which it must hold exactly once. */
export function placeHomeProof(html, read = siteReader()) {
  const parts = html.split(HOME_MARKER);
  if (parts.length !== 2) throw new Error(`site/index.html must hold ${HOME_MARKER} exactly once`);
  const page = parts.join(renderLabProof(read, '', { plain: true }));
  const figure = page.split('<!--FAILOVER_FIGURE-->');
  if (figure.length !== 2) throw new Error('Expected the featured failover figure exactly once');
  return figure.join(failoverFigure(read('data/failover/results.json')));
}

/** Render the lab pages into `dist` from the templates in `root` (site/). Returns {page: html}. */
export function renderLabPages({ root = 'site', read = siteReader(root), weeks = probeWeeks(root) } = {}) {
  const out = {};
  for (const [page, { marker }] of Object.entries(PAGES)) {
    const template = readFileSync(join(root, page, 'index.html'), 'utf8');
    if (template.split(marker).length !== 2) throw new Error(`site/${page}/index.html must hold ${marker} exactly once`);
    const body = page === 'evidence' ? renderEvidence(read) : page === 'providers' ? renderPartners(read) : page === 'provider-brief' ? renderProviderBrief(read) : page === 'one-pager' ? renderLabProof(read) : renderProviderEconomics(read, weeks);
    out[page] = template.replace(marker, body);
    if (/<!--[A-Z_]+-->/.test(out[page])) throw new Error(`Unresolved content marker in ${page}`);
  }
  return out;
}

/*
 * Plain openings (mission rnd-site-human PR 3 and 4, 2026-11-16/17; the founder found the site "too technical / jargon"
 * and "hard to navigate"; PLAN A4). renderOpening() renders one opening: "In short" (two plain sentences), "What we
 * found", "Why it matters" and a one-line "Limit". Today only the field notes open with it (scripts/note-openings.mjs,
 * from site/data/note-openings.json); the lab-page openings of PR 3 were not shipped, because on the built lab pages
 * they repeated the hero and the "What it is." section that follows. Their lab-page section shape went with them: the
 * opening renders in a field note's shape only (its own tests: scripts/plain-opening.test.mjs).
 *
 * Where each word and number comes from (fail closed, every reason a build stop):
 *   - a plain string: words only, with no digit and no number word (statesNumber), and none of the plan's banned lab
 *     words (plainBanned, scripts/plain-words.mjs);
 *   - { "quote": "…" }: a passage of the same page's own text, verbatim. The lab's generator rendered that text from its
 *     pinned record, so a number in a quote is the record's number as the page already states it; a quote the page no
 *     longer holds (the record changed) stops the build;
 *   - { "value": { "source", "format" } }: a number read from a measured experiment record and linked to it (num());
 *   - { "window": { "from", "to" } }: dates read from a record, as the proof strip shows them.
 * A `glossary` map links the first use of a phrase in the plain words to its entry on How we test (methods/#glossary-
 * <entry>, the map of PR 2); a phrase that is not used, or an entry the glossary does not hold, stops the build.
 * A `pairs` list links a written plan to its result (the caller checks that both are built and link each other).
 *
 * CHECKED_OPEN is the closed native <details> titled "How we checked" that a page's record identifiers fold into
 * (scripts/note-openings.mjs foldNoteChecks); taking the folds' own tags out gives back the page byte for byte
 * (unfoldChecks).
 */
export const CHECKED_SUMMARY = 'How we checked';
export const CHECKED_OPEN = `<details class="method-details lab-checked"><summary>${CHECKED_SUMMARY} <span aria-hidden="true">+</span></summary>`;
const CHECKED_CLOSE = '</details>';

const BLOCK_TAGS = 'p|li|ul|ol|dl|dt|dd|div|section|article|header|footer|aside|nav|main|h[1-6]|table|thead|tbody|tfoot|tr|td|th|caption|figure|figcaption|details|summary|blockquote|pre|br|hr';
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeRefs = t => t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, r) => (r[0] === '#' ? String.fromCodePoint(/^#x/i.test(r) ? parseInt(r.slice(2), 16) : Number(r.slice(1))) : NAMED[r.toLowerCase()] ?? m));

/** The text a reader sees in an HTML fragment: block tags break words, inline tags do not; scripts, styles and drawings out.
 *  Input contract: the markup this repository's generators write. A comment becomes a space here, where a
 *  browser shows nothing; the build refuses one with no white space beside it (scripts/page-shapes.mjs).
 *  The output is text for analysis, never written as HTML. The strip repeats until nothing changes, so a tag rebuilt
 *  from fragments is stripped too; a '<' left after that (an unclosed tag) becomes a space, so no "<" from raw markup
 *  survives; an escaped &lt; is decoded after that and stays, as text. */
const BLOCK_TAG_RE = new RegExp(`</?(?:${BLOCK_TAGS})\\b[^>]*>`, 'gi');
export function blockText(html) {
  let text = String(html), before;
  do {
    before = text;
    text = text
      .replace(/<(script|style|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(BLOCK_TAG_RE, ' ')
      .replace(/<[^>]*>/g, '');
  } while (text !== before);
  return decodeRefs(text.replace(/</g, ' ')).replace(/\s+/g, ' ').trim();
}

/** The end (index after its close tag) of the element whose open tag starts at `at`, nesting counted. */
export function elementEnd(html, at) {
  const name = /^<([a-z][a-z0-9]*)/i.exec(html.slice(at))?.[1];
  if (!name) throw new Error(`no element at ${at}`);
  const tags = new RegExp(`<(/?)${name}\\b[^>]*>`, 'gi');
  tags.lastIndex = at;
  let depth = 0;
  for (let m; (m = tags.exec(html));) { depth += m[1] ? -1 : 1; if (depth === 0) return m.index + m[0].length; }
  throw new Error(`unclosed <${name}> at ${at}`);
}

// What may stand right before a number: nothing; a letter or one of . , : ) · and a space; or an opening bracket or quote
// mark at the start or after a space. Not after a word with "&" in it, which may be a character reference decodeRefs left alone.
const BEFORE_NUMBER = /(?:^|(?<!&\S*)[\p{L}.,:)·] |(?:^| )[(\["“‘])$/u;
/** Whether `text` holds `quote` at a place where it states the same number. A quote that does not start with a letter
 *  counts only after BEFORE_NUMBER: '2 percent' is not found in '12 percent', '1.2 percent', '−2 percent', '$2 percent',
 *  '1-2 percent' or '&minus;2 percent'. A quote that ends with a digit may not precede a digit, nor a '.' or ',' that itself
 *  touches a digit. A quote that ends with a digit and a '.' or ',' may not precede a digit. Any other mark after it ('1' in '1-2') is not checked. A sign or currency written as a word
 *  ('minus 2') is not checked either, and neither is a word before a quote that starts with a letter ('one of six' is
 *  found in 'none of six'). Input contract: `text` is blockText() of the repo's own page and `quote` comes from
 *  the repo's own openings. */
export function quotedIn(text, quote) {
  const digit = c => c !== undefined && c >= '0' && c <= '9';
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    if (!/^\p{L}/u.test(quote) && !BEFORE_NUMBER.test(text.slice(0, at))) continue;
    if (/[0-9][.,]$/.test(quote) && digit(text[end])) continue;
    if (digit(quote.at(-1)) && (digit(text[end]) || (/[.,]/.test(text[end] ?? '') && digit(text[end + 1])))) continue;
    return true;
  }
  return false;
}

/** One part of an opening (a string, a segment, or a list of segments) as HTML; `ctx` carries the page and the glossary. */
function renderSegments(read, part, ctx, where) {
  const segments = Array.isArray(part) ? part : [part];
  if (!segments.length) throw new Error(`${where}: empty`);
  // The first use, across the whole opening, of each glossary phrase not linked yet. Only a link is added: the words,
  // a quote's included, stay as they are.
  const link = text => {
    for (const [phrase, entry] of [...ctx.glossary]) {
      const words = escape(phrase);
      const m = new RegExp(`(?<![\\w-])${words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).exec(text);
      if (!m) continue;
      text = `${text.slice(0, m.index)}\u0000${ctx.links.length}\u0000${text.slice(m.index + words.length)}`;
      ctx.links.push(`<a class="glossary-link" href="${ctx.up}methods/#glossary-${entry}">${words}</a>`);
      ctx.glossary.delete(phrase);
    }
    return text;
  };
  // The checks run per segment, so no join may run two words or numbers together. Words that only mean something else
  // side by side ('2' and 'thousand') are not caught. Two segments touch only at a space, after an
  // opening bracket or quote mark that follows a space, or before closing punctuation that ends its segment or has a
  // space after it. A segment that starts with a digit, or a point and a digit, also needs BEFORE_NUMBER in front ('− ' and '2' are refused).
  let said = '';
  const joined = (html, text, at) => {
    const apart = !said || / $|(?:^| )[(\["“‘]$/.test(said) || /^(?: |[.,;:!?)\]”’"]+(?: |$))/.test(text);
    if (!apart || (/^[.,]?\p{N}/u.test(text) && !BEFORE_NUMBER.test(said))) throw new Error(`${at}: joins the segment before it inside a word or number; keep each word and number in one segment`);
    said += text;
    return html;
  };
  return segments.map((seg, i) => {
    const at = `${where}[${i}]`;
    if (typeof seg === 'string') {
      if (!seg) throw new Error(`${at}: empty words`);
      if (statesNumber(seg)) throw new Error(`${at}: plain words state a number (a digit or a number word); quote the page or read the record`);
      return joined(link(escape(seg)), seg, at);
    }
    if (seg && typeof seg.quote === 'string') {
      if (!seg.quote || seg.quote !== seg.quote.trim()) throw new Error(`${at}: a quote is empty or has white space at an end`);
      if (!quotedIn(ctx.pageText, seg.quote)) throw new Error(`${at}: the page no longer says "${seg.quote}" (a quote must be the page's own words, verbatim)`);
      return joined(link(escape(seg.quote)), seg.quote, at);
    }
    if (seg?.value || seg?.window) {
      const html = seg.value ? num(read, seg.value.source, seg.value.format, ctx.up) : claimWindow(read, seg.window).replace(/^Measured /, '').replace(/\.$/, '');
      return joined(html, blockText(html), at);
    }
    throw new Error(`${at}: not words, a quote, a value or a window`);
  }).join('').replace(/\u0000(\d+)\u0000/g, (_, n) => ctx.links[n]);
}

/** The opening section for one page. `pageText` is the page's own text, before the opening, for the quotes; `config`
 *  names the opening's source in error messages. The parts sit in a field note's reading column (scripts/note-openings.mjs,
 *  the only built use), under an <h2> the note's own "On this page" list can name; `plan: true` in the opening (a plan
 *  page) heads its findings "Not run yet: what would count as a yes", or, when `pairs` links its published result,
 *  "The plan: what would count as a yes"; `more` replaces the closing line. */
export function renderOpening(read, lab, opening, { pageText, up = '../../', glossaryIds = null, config = 'opening', more = null } = {}) {
  const where = `${config} ${lab}`;
  for (const key of Object.keys(opening)) if (!['short', 'found', 'why', 'limit', 'glossary', 'pairs', 'plan'].includes(key)) throw new Error(`${where}: unknown field '${key}'`);
  if (opening.plan !== undefined && opening.plan !== true) throw new Error(`${where}: 'plan' is true or absent`);
  for (const key of ['short', 'found', 'why', 'limit']) if (opening[key] === undefined) throw new Error(`${where}: no '${key}'`);
  if (!Array.isArray(opening.found) || !opening.found.length || opening.found.length > 3) throw new Error(`${where}: 'found' holds one to three findings`);
  const glossary = new Map(Object.entries(opening.glossary ?? {}));
  for (const [phrase, entry] of glossary) {
    if (!phrase.trim() || statesNumber(phrase) || /[{}]/.test(phrase)) throw new Error(`${where}: glossary phrase '${phrase}' must be words, with no digit or number word`);
    if (typeof entry !== 'string' || !GLOSSARY_ENTRY.test(entry)) throw new Error(`${where}: glossary entry '${entry}' is not a slug`);
    if (glossaryIds && !glossaryIds.has(entry)) throw new Error(`${where}: glossary entry '${entry}' is not on How we test (methods/#glossary-${entry})`);
  }
  const ctx = { pageText, up, glossary, links: [] };
  const short = renderSegments(read, opening.short, ctx, `${where} short`);
  const found = opening.found.map((f, i) => `<li>${renderSegments(read, f, ctx, `${where} found[${i}]`)}</li>`).join('');
  const why = renderSegments(read, opening.why, ctx, `${where} why`);
  const limit = renderSegments(read, opening.limit, ctx, `${where} limit`);
  if (ctx.glossary.size) throw new Error(`${where}: glossary ${[...ctx.glossary.keys()].map(p => `'${p}'`).join(', ')} not used in the plain words`);
  const sentences = blockText(short).split(/(?<=[.?!])\s+(?=[A-Z])/).filter(Boolean);
  if (sentences.length !== 2) throw new Error(`${where}: "In short" is two sentences, not ${sentences.length}`);
  const pairs = (opening.pairs ?? []).map((p, i) => {
    if (!p?.plan?.href || !p?.plan?.label || !p?.result?.href || !p?.result?.label) throw new Error(`${where}: pairs[${i}] needs a plan and a result, each with a label and an href`);
    for (const x of [p.plan, p.result]) if (statesNumber(x.label.replace(/\bEXP \d{3}\b/g, ''))) throw new Error(`${where}: pairs[${i}] label '${x.label}' states a number`);
    return `<li><a href="${up}${escape(p.plan.href)}">${escape(p.plan.label)}</a> · <a href="${up}${escape(p.result.href)}">${escape(p.result.label)}</a></li>`;
  });
  const banned = bannedIn(blockText(`${short} ${found} ${why} ${limit}`), [...jargon, ...plainBanned]);
  if (banned.length) throw new Error(`${where}: the opening uses a banned lab word:\n  ${banned.join('\n  ')}`);
  const head = '<section class="note-opening lab-opening" id="in-short" aria-labelledby="in-short-title"><h2 id="in-short-title">In short</h2><div class="note-opening-prose">';
  const foundHead = !opening.plan ? 'What we found' : opening.pairs?.length ? 'The plan: what would count as a yes' : 'Not run yet: what would count as a yes';
  return head
    + `<p class="lab-opening-short">${short}</p>`
    + `<h3 class="lab-opening-head" id="opening-found">${foundHead}</h3><ul class="lab-opening-found">${found}</ul>`
    + `<h3 class="lab-opening-head" id="opening-why">Why it matters</h3><p class="lab-opening-why">${why}</p>`
    + `<p class="lab-limit lab-opening-limit"><strong>Limit:</strong> ${limit}</p>`
    + (pairs.length ? `<p class="lab-opening-head">The plan, written before the run, and its result</p><ul class="lab-opening-pairs">${pairs.join('')}</ul>` : '')
    + `<p class="lab-opening-more">${more ?? `The detail follows. Lab words link to <a href="${up}methods/#glossary">what they mean</a>, and the record’s identifiers sit under “${CHECKED_SUMMARY}”.`}</p>`
    + '</div></section>';
}

/** A page's "How we checked" folds undone: the fold tags taken out, nothing else. Shows that a fold keeps its text byte for byte. */
export function unfoldChecks(html) {
  let out = html, at;
  while ((at = out.indexOf(CHECKED_OPEN)) >= 0) {
    const end = elementEnd(out, at);
    out = `${out.slice(0, at)}${out.slice(at + CHECKED_OPEN.length, end - CHECKED_CLOSE.length)}${out.slice(end)}`;
  }
  return out;
}

/** The glossary entry ids that How we test (methods/index.html under `root`) holds. A build-time guard: it reads the
 *  methods page as the repo authors it. A <div id="glossary-…"> inside an HTML comment would count here; the build
 *  refuses a tag inside a comment (scripts/page-shapes.mjs). */
export function glossaryIds(root = 'site') {
  const page = readFileSync(join(root, 'methods/index.html'), 'utf8');
  return new Set([...page.matchAll(/<div id="glossary-([a-z0-9-]+)">/g)].map(m => m[1]));
}

/** `href` from the page at dist-relative `rel`, as a dist-relative file path (a folder link to its index.html).
 *  It resolves the page-relative hrefs the repo's generators write ('plan.html', '../journal/x.html'). A href from the
 *  site root ('/plan.html') would be read as page-relative; the build refuses one (scripts/page-shapes.mjs). */
export function resolveHref(rel, href) {
  const parts = rel.split('/').slice(0, -1);
  for (const seg of href.split('/')) { if (seg === '..') parts.pop(); else if (seg && seg !== '.') parts.push(seg); }
  const out = parts.join('/');
  return href.endsWith('/') || href === '' ? `${out}${out ? '/' : ''}index.html` : out;
}
const GITHUB_BLOB = 'https://github.com/odin-labs-ai/odin-rnd/blob/main/';

/** Whether the page `html` at dist-relative `rel` links `target`: locally, or (a record) as its experiment file on GitHub. */
export function pageLinks(html, rel, target) {
  // Only an <a> anchor outside a comment, <script>, <style>, <title> and <textarea> counts. This reads a double-quoted href
  // and would take title='see href="plan.html"' for a link; the build refuses any other quoting, and href= inside
  // another attribute (scripts/page-shapes.mjs).
  const hrefs = [...String(html).replace(/<!--[\s\S]*?-->|<(script|style|title|textarea)\b[\s\S]*?<\/\1>/gi, ' ').matchAll(/<a\b[^>]*?\shref="([^"]*)"/gi)].map(m => m[1]);
  const local = hrefs.map(h => decodeRefs(h.replace(/[?#][\s\S]*$/, ''))).filter(h => h && !/^[a-z][a-z0-9+.-]*:/i.test(h)).map(h => resolveHref(rel, h));
  if (local.includes(target)) return true;
  const exp = /^data\/([a-z0-9-]+)\/(preregistration|results)\.json$/.exec(target);
  return Boolean(exp) && hrefs.includes(`${GITHUB_BLOB}experiments/${exp[1]}/${exp[2]}.json`);
}
