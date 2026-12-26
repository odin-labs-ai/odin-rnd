// The health page's top sections: which daily labs are stale at this build, and the repairs, step by step.
//
// "Stale now" comes from the same labHealth entries as the table below it, never from a typed list.
//
// The repair is one closed case, told once: Lab 06 on 25 December 2026. Its times are constants here, next to the words
// about them, because the words fit no other case. Each time is public (the pull request, the alarm's reports, the
// publish run, the lab's record). The three run times must be, as exact text, among the published runs on the entry the table shows,
// or the build stops. Ages and durations are computed.
//
// Later repairs are entries in site/data/lab-repairs.json (readRepairs, renderRepairSteps). An entry types
// which published run was the last one before the delay, and the steps no record holds. Its state (in progress, newer runs
// published, current again) is read from the lab's counted runs. The record holds no publishing times, so nothing here
// says when newer runs came out, or whether a lab past the limit today is in the same delay or a new one.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { escape, realInstant } from './lab-kit.mjs';

const HOUR = 3600000;
const REPO = 'https://github.com/odin-labs-ai/odin-rnd';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = d => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
const clock = d => d.toISOString().slice(11, 16);
const utc = d => d.toISOString().replace('.000Z', 'Z');
const at = (d, { year = false } = {}) => `<time datetime="${utc(d)}">${day(d)}${year ? ` ${d.getUTCFullYear()}` : ''}, ${clock(d)} UTC</time>`;
const hours = (from, to) => ((to - from) / HOUR).toFixed(1);
const labLink = e => `<a href="../../${escape(e.page)}">${escape(e.label)}: ${escape(e.title)}</a>`;

const time = iso => realInstant(iso) ?? (() => { throw new Error(`${iso} is not a real time`); })();
export const REPAIR = Object.freeze({
  lab: 'review',
  update: `${REPO}/pull/430`,
  staleFrom: time('2026-12-24T06:00:22Z'), // 48 hours after the last run published before the delay
  lastRunBefore: time('2026-12-22T06:00:22Z'),
  cancelledRunAt: time('2026-12-23T06:16:48Z'), // the run whose result was not offered to this site: a private job was cancelled
  updateOfferedAt: time('2026-12-24T07:08:29Z'),
  firstAlarmAt: time('2026-12-24T10:09:33Z'), // the first report that marks #430 as waiting too long
  labNamedAt: time('2026-12-25T10:37:15Z'), // the first report that holds each lab's age
  mergedAt: time('2026-12-25T13:51:56Z'),
  publishedAt: time('2026-12-25T14:08:07Z'),
  newestRunAfter: time('2026-12-24T07:01:54Z'),
});

/** The daily labs past the limit at this build, or the plain sentence that there are none. */
export function renderStaleNow(entries, { now, staleAfterHours, repairs = [] }) {
  const daily = entries.filter(e => e.cadence === 'daily');
  for (const e of daily) if (!Number.isFinite(e.ageHours)) throw new Error(`${e.experiment}: a daily lab without a readable age`);
  const stale = daily.filter(e => e.ageHours > staleAfterHours).sort((a, b) => b.ageHours - a.ageHours);
  // Only the delay an entry is about: it is the lab's last repair, and the newest counted run is still the one it starts from.
  const told = e => { const r = last(e); return r?.lastRun === e.latest ? r : undefined; };
  const last = e => shownRepairs(repairs, now).find(r => r.lab === e.experiment); // readRepairs: newest first
  const list = stale.map(e => `<li><p class="lab-badge" data-state="stale"><strong>Stale</strong> ${labLink(e)}</p><p>Newest counted run: ${at(new Date(e.latest))}, ${(e.ageHours / 24).toFixed(1)} days before this page was built.${e.uncounted ? ' Later runs checked files its record does not cite, so they do not count.' : ''} ${told(e) ? `<a href="#${repairId(told(e))}">The cause and the repair, step by step</a>.` : last(e) ? `<a href="#${repairId(last(e))}">The last repair of this lab that this page tells</a>. It may not be about this delay.` : 'This page does not tell the cause or a repair of this delay.'}</p></li>`).join('');
  const head = stale.length ? `${stale.length} of ${daily.length} daily labs ${stale.length === 1 ? 'is' : 'are'} stale` : 'No daily lab is stale';
  return `<h2 id="stale-title">${head}</h2><p class="lab-source">When this page was built, ${at(now, { year: true })}. A daily lab is stale when its newest counted run is more than ${staleAfterHours} hours old. A run counts when it checked the files the lab's record cites.</p>${stale.length ? `<ul class="lab-stale-now">${list}</ul>` : ''}`;
}

/** The repair as four steps. Empty for a moment before the repaired site was published, and for a root without the lab. */
export function renderRepair(entries, { now, staleAfterHours }) {
  const t = REPAIR;
  if (now < t.publishedAt) return '';
  const entry = entries.find(e => e.experiment === t.lab);
  // Only a test's own root can lack the lab: for the published site labHealth refuses a missing or unreadable daily lab.
  if (!entry) return '';
  for (const run of [t.lastRunBefore, t.cancelledRunAt, t.newestRunAfter].map(utc)) if (!entry.ranAt.includes(run)) throw new Error(`${t.lab}: the run of ${run}, which the health page names, is not among its published runs`);
  const name = escape(entry.label);
  const past = Math.round((t.publishedAt - t.staleFrom) / HOUR), alarmed = Math.round((t.publishedAt - t.firstAlarmAt) / HOUR);
  const steps = [
    ['Found', at(t.firstAlarmAt), `<p>Our public check reported that an update for ${name} had been waiting for ${Math.round((t.firstAlarmAt - t.updateOfferedAt) / HOUR)} hours. The lab had passed the ${staleAfterHours}-hour limit on ${at(t.staleFrom)}.</p><p>From ${at(t.labNamedAt)}, when we taught it to read each lab's age, it named the lab itself too. The repair came ${alarmed} hours after the first report. That is too slow.</p>`],
    ['The cause', `${day(t.cancelledRunAt)} to ${day(t.mergedAt)}`, `<p>The lab did run on ${at(t.cancelledRunAt)}, but the job on our own systems that offers its result to this site was cancelled. So nothing new appeared, and the lab went past the limit.</p><p>The next update was offered on ${at(t.updateOfferedAt)}, already too late. Then our own merge check kept refusing it, because it could not read one log. That made the delay longer; it did not start it.</p>`],
    ['The repair', at(t.mergedAt), `<p>A person started an AI session. It worked out the cause, had the waiting update reviewed and got it merged: <a href="${escape(t.update)}">the update on GitHub</a>, with the runs of ${day(t.cancelledRunAt)} and ${day(t.newestRunAfter)}.</p>`],
    ['The proof', at(t.publishedAt), `<p>The site was published again with ${name}'s run of ${at(t.newestRunAfter)}. That run was ${hours(t.newestRunAfter, t.publishedAt)} hours old at that moment, so the lab was current again.</p>`],
  ].map(([title, when, body], i) => `<li><span class="phase-number">${i + 1}</span><div><h3>${title}</h3><p class="lab-repair-when">${when}</p></div><div class="lab-repair-body">${body}</div></li>`).join('\n');
  const again = entry.ageHours > staleAfterHours ? `<p><strong>${name} is stale again.</strong> When this page was built, its newest counted run was more than ${staleAfterHours} hours old.</p>` : '';
  return `<section class="company-section company-width" id="repair" aria-labelledby="repair-title">
<div class="company-section-heading"><h2 id="repair-title">How ${name} became current again</h2><p>${day(t.staleFrom)} to ${day(t.publishedAt)} ${t.publishedAt.getUTCFullYear()}. Past the limit for ${past} hours. From the first alarm to the repaired site: ${alarmed} hours.</p></div>
<ol class="bench-phases">
${steps}
</ol>
<div class="company-prose lab-repair-honest"><p><strong>This was not automatic.</strong> The alarm runs by itself, but it only reports. A person started the session that did the rest.</p><p><strong>This repair did not change the merge check.</strong> It only got the waiting update merged. Correcting the check that refused it is separate work.</p><p><strong>The alarm is stricter than this page.</strong> It reports a daily lab after 24 hours, this page after ${staleAfterHours}. So a lab can be current here while the alarm still names it.</p>${again}<p class="lab-source">What you can check: the run times in <a href="../../data/labs/${escape(t.lab)}/record.json">${name}'s record</a>, the update and its merge on GitHub, and the public runs: <a href="${REPO}/actions/runs/51562528356">the first alarm</a>, <a href="${REPO}/actions/runs/51771607208">the first alarm that names the lab</a> and <a href="${REPO}/actions/runs/51795259915">the publishing of the repaired site</a>. What you cannot check: the cancelled job on our own systems, the refusals and the review, because those systems are private.</p></div>
</section>`;
}

export const REPAIRS_FILE = 'data/lab-repairs.json';
/** The steps an entry may hold, in this order. The others on the page (stale, published, current) are computed. */
export const TYPED_STEPS = Object.freeze({ cause: 'Cause found', prepared: 'Repair prepared', landed: 'Repair and update merged' });
const PUBLIC_LINK = /^https:\/\/github\.com\/odin-labs-ai\/odin-rnd\/(?:pull\/[1-9]\d*|commit\/[0-9a-f]{40})$/;
const says = value => typeof value === 'string' && value.trim() !== '';
const repairId = r => `repair-${r.lab}-${r.lastRun.slice(0, 10)}`;
// A build from before an entry's last typed step does not tell it, as with the repair above.
const shownRepairs = (repairs, now) => repairs.filter(r => r.steps.every(s => realInstant(s.at) <= now));

/** Why an entry of the data file may not be shown; empty when it may. */
export function repairProblems(r) {
  const problems = [], name = `${REPAIRS_FILE} ${r?.lab}`;
  const start = realInstant(r?.lastRun);
  if (!says(r?.lab) || !/^[a-z0-9-]+$/.test(r.lab)) problems.push(`${name}: no lab`);
  if (!start) problems.push(`${name}: lastRun is not a real time`);
  if (!says(r?.check) || !Array.isArray(r.honest) || !r.honest.length || !r.honest.every(h => says(h?.lead) && says(h.text))) problems.push(`${name}: honest and check must say something`);
  const steps = Array.isArray(r?.steps) ? r.steps : [];
  // A repair under way holds the steps so far: the first one, two or three, never a later one without the earlier.
  if (!steps.length || steps.length > Object.keys(TYPED_STEPS).length || steps.some((s, i) => s?.step !== Object.keys(TYPED_STEPS)[i])) problems.push(`${name}: steps must be ${Object.keys(TYPED_STEPS).join(', ')}, in that order`);
  let before = start;
  for (const s of steps) {
    const when = realInstant(s?.at);
    if (!when || when < before) problems.push(`${name} ${s?.step}: ${s?.at} is not a real time, or is before the step before it`);
    before = when ?? before;
    if (!Array.isArray(s?.what) || !s.what.length || !s.what.every(says)) problems.push(`${name} ${s?.step}: says nothing`);
    if (!Array.isArray(s?.links) || !s.links.length || !s.links.every(l => says(l?.text) && PUBLIC_LINK.test(l.href))) problems.push(`${name} ${s?.step}: needs links to a pull request or commit of the public repository, and only those`);
  }
  return problems;
}

/** The entries of the data file, newest delay first. The published site must have the file; a test's own root may not. */
export function readRepairs(root, { required = false } = {}) {
  const file = join(root, REPAIRS_FILE);
  if (!required && !existsSync(file)) return [];
  const { repairs } = JSON.parse(readFileSync(file, 'utf8'));
  const problems = Array.isArray(repairs) ? repairs.flatMap(repairProblems) : [`${REPAIRS_FILE}: no list of repairs`];
  if (!problems.length && new Set(repairs.map(repairId)).size !== repairs.length) problems.push(`${REPAIRS_FILE}: two entries for one delay`);
  if (problems.length) throw new Error(`Lab repairs refused:\n  ${problems.join('\n  ')}`);
  return [...repairs].sort((a, b) => b.lastRun.localeCompare(a.lastRun));
}

/** Each repair of the data file as six steps; what is not in the lab's record yet says so. */
export function renderRepairSteps(repairs, entries, { now, staleAfterHours }) {
  const daily = r => entries.find(e => e.experiment === r.lab && e.cadence === 'daily');
  const stale = r => new Date(realInstant(r.lastRun).getTime() + staleAfterHours * HOUR);
  for (const r of repairs) {
    if (!daily(r)) throw new Error(`${REPAIRS_FILE}: ${r.lab} is not a daily lab of this site`);
    // Among the published runs, not the counted ones: a record that later cites a new version must not stop the build here.
    if (!daily(r).ranAt.includes(r.lastRun)) throw new Error(`${r.lab}: the run of ${r.lastRun}, from which ${REPAIRS_FILE} counts, is not among its published runs`);
    if (realInstant(r.steps[0].at) <= stale(r)) throw new Error(`${r.lab}: the first step of ${REPAIRS_FILE} is from before the lab went stale`);
  }
  return shownRepairs(repairs, now).map(r => {
    const entry = daily(r);
    const name = escape(entry.label), record = `<a href="../../data/labs/${escape(r.lab)}/record.json">${name}'s record</a>`;
    const staleFrom = stale(r);
    const newer = entry.counted.filter(run => run > r.lastRun).sort();
    // A later repair of this lab starts from a run that was published after this delay, whatever the record cites today.
    const next = repairs.filter(o => o.lab === r.lab && o.lastRun > r.lastRun).at(-1), came = newer.length > 0 || Boolean(next);
    const current = newer.length > 0 && entry.ageHours <= staleAfterHours;
    // Newer runs, but past the limit at this build: said as the lab's state today, not as this repair being unfinished.
    const [state, word] = !came ? ['in-progress', 'In progress'] : current ? ['current', 'Current again'] : ['published', 'Newer runs published'];
    const typed = Object.entries(TYPED_STEPS).map(([key, title]) => {
      const s = r.steps.find(x => x.step === key);
      if (!s) return [title, null, `<p>${came ? 'Not written down here.' : 'Not yet.'}</p>`];
      return [title, at(realInstant(s.at)), `${s.what.map(p => `<p>${escape(p)}</p>`).join('')}<p>On GitHub: ${s.links.map(l => `<a href="${escape(l.href)}">${escape(l.text)}</a>`).join(', ')}.</p>`];
    });
    const newest = newer.length ? at(realInstant(newer.at(-1))) : '';
    const steps = [
      ['Went stale', at(staleFrom), `<p>The newest counted run was from ${at(realInstant(r.lastRun))}. After ${staleAfterHours} hours without a newer one on this site, a daily lab is stale.</p>`],
      ...typed,
      ['New runs published', newer.length ? `newest run ${newest}` : next ? `a run of ${at(realInstant(next.lastRun))}` : null, newer.length ? `<p>${record} now holds newer counted runs. The newest is from ${newest}.</p>` : next ? `<p>A newer run was published after this delay: the next repair of this lab on this page starts from it.</p>` : `<p>Not yet. When this page was built, ${record} held no newer counted run.</p>`],
      ['Current again', came ? `${current ? '' : 'not '}at this build, ${at(now)}` : null, current ? `<p>When this page was built, the newest counted run was ${entry.ageHours.toFixed(1)} hours old. That is within the ${staleAfterHours} hours.</p>` : `<p>${came ? `Newer runs are published. But when this page was built, the newest counted one was ${(entry.ageHours / 24).toFixed(1)} days old, past the ${staleAfterHours} hours, so the lab was stale then. The top of this page says so too.` : 'Not yet. This step follows from the record, not from a text we change by hand.'}</p>`],
    ].map(([title, when, body], i) => `<li${when ? '' : ' data-step="open"'}><span class="phase-number">${i + 1}</span><div><h3>${title}</h3><p class="lab-repair-when">${when ?? 'open'}</p></div><div class="lab-repair-body">${body}</div></li>`).join('\n');
    const id = repairId(r);
    return `<section class="company-section company-width lab-repair-steps" id="${id}" aria-labelledby="${id}-title">
<div class="company-section-heading"><h2 id="${id}-title">${name}: the repair, step by step</h2><p class="lab-badge" data-state="${state}"><strong>${word}</strong> This delay began ${at(staleFrom, { year: true })}.</p></div>
<ol class="bench-phases" role="list">
${steps}
</ol>
<div class="company-prose lab-repair-honest">${r.honest.map(h => `<p><strong>${escape(h.lead)}</strong> ${escape(h.text)}</p>`).join('')}<p class="lab-source">${escape(r.check)}</p></div>
</section>`;
  }).join('\n');
}
