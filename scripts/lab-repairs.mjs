// The health page's two top sections: which daily labs are stale at this build, and one past repair, step by step.
//
// "Stale now" comes from the same labHealth entries as the table below it, never from a typed list.
//
// The repair is one closed case, told once: Lab 06 on 25 December 2026. Its times are constants here, next to the words
// about them, because the words fit no other case. Each time is public (the pull request, the alarm's
// reports, the publish run). The three run times must be in the lab's published record or the build stops; a root without
// that record, such as a test's, does not tell the story. Ages and durations are computed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { escape, realInstant } from './lab-kit.mjs';

const HOUR = 3600000;
const REPO = 'https://github.com/odin-labs-ai/odin-rnd';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = d => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
const clock = d => d.toISOString().slice(11, 16);
const at = (d, { year = false } = {}) => `<time datetime="${d.toISOString().replace('.000Z', 'Z')}">${day(d)}${year ? ` ${d.getUTCFullYear()}` : ''}, ${clock(d)} UTC</time>`;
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

/** True when this root publishes the repaired lab. Throws when its record no longer holds the three runs the page names. */
export function repairInRecord(root) {
  const file = join(root, `data/labs/${REPAIR.lab}/record.json`);
  let json;
  // Only a record that is not there means "no story". Any other read error stops the build.
  try { json = readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  // A run counts by its exact UTC text; an array, or a time without its zone, is not a run time.
  const ran = new Set(JSON.parse(json).runs.map(r => typeof r.ranAt === 'string' ? realInstant(r.ranAt)?.getTime() : undefined));
  for (const k of ['lastRunBefore', 'cancelledRunAt', 'newestRunAfter']) if (!ran.has(REPAIR[k].getTime())) throw new Error(`${file}: the run of ${REPAIR[k].toISOString()}, which the health page names, is not in it`);
  return true;
}

/** The daily labs past the limit at this build, or the plain sentence that there are none. */
export function renderStaleNow(entries, { now, staleAfterHours }) {
  const daily = entries.filter(e => e.cadence === 'daily');
  for (const e of daily) if (!Number.isFinite(e.ageHours)) throw new Error(`${e.experiment}: a daily lab without a readable age`);
  const stale = daily.filter(e => e.ageHours > staleAfterHours).sort((a, b) => b.ageHours - a.ageHours);
  const list = stale.map(e => `<li><p class="lab-badge" data-state="stale"><strong>Stale</strong> ${labLink(e)}</p><p>Last published run: ${at(new Date(e.latest))}, ${(e.ageHours / 24).toFixed(1)} days before this page was built. This page does not tell the cause or a repair of this delay.</p></li>`).join('');
  const head = stale.length ? `${stale.length} of ${daily.length} daily labs ${stale.length === 1 ? 'is' : 'are'} stale` : 'No daily lab is stale';
  return `<h2 id="stale-title">${head}</h2><p class="lab-source">When this page was built, ${at(now, { year: true })}. A daily lab is stale when its last published run is more than ${staleAfterHours} hours old.</p>${stale.length ? `<ul class="lab-stale-now">${list}</ul>` : ''}`;
}

/** The repair as four steps. Empty when the page is built for a moment before the repaired site was published. */
export function renderRepair(entries, { now, staleAfterHours }) {
  const t = REPAIR;
  if (now < t.publishedAt) return '';
  const entry = entries.find(e => e.experiment === t.lab);
  if (!entry) throw new Error(`the health page tells the repair of ${t.lab}, but no entry for it was read`);
  const name = escape(entry.label);
  const past = Math.round((t.publishedAt - t.staleFrom) / HOUR), alarmed = Math.round((t.publishedAt - t.firstAlarmAt) / HOUR);
  const steps = [
    ['Found', at(t.firstAlarmAt), `<p>Our public check reported that an update for ${name} had been waiting for ${Math.round((t.firstAlarmAt - t.updateOfferedAt) / HOUR)} hours. The lab had passed the ${staleAfterHours}-hour limit on ${at(t.staleFrom)}.</p><p>From ${at(t.labNamedAt)}, when we taught it to read each lab's age, it named the lab itself too. The repair came ${alarmed} hours after the first report. That is too slow.</p>`],
    ['The cause', `${day(t.cancelledRunAt)} to ${day(t.mergedAt)}`, `<p>The lab did run on ${at(t.cancelledRunAt)}, but the job on our own systems that offers its result to this site was cancelled. So nothing new appeared, and the lab went past the limit.</p><p>The next update was offered on ${at(t.updateOfferedAt)}, already too late. Then our own merge check kept refusing it, because it could not read one log. That made the delay longer; it did not start it.</p>`],
    ['The repair', at(t.mergedAt), `<p>A person started an AI session. It worked out the cause, had the waiting update reviewed and got it merged: <a href="${escape(t.update)}">the update on GitHub</a>, with the runs of ${day(t.cancelledRunAt)} and ${day(t.newestRunAfter)}.</p>`],
    ['The proof', at(t.publishedAt), `<p>The site was published again with ${name}'s run of ${at(t.newestRunAfter)}. That run was ${hours(t.newestRunAfter, t.publishedAt)} hours old at that moment, so the lab was current again.</p>`],
  ].map(([title, when, body], i) => `<li><span class="phase-number">${i + 1}</span><div><h3>${title}</h3><p class="lab-repair-when">${when}</p></div><div class="lab-repair-body">${body}</div></li>`).join('\n');
  const again = entry.ageHours > staleAfterHours ? `<p><strong>${name} is stale again.</strong> When this page was built, its last published run was more than ${staleAfterHours} hours old.</p>` : '';
  return `<section class="company-section company-width" id="repair" aria-labelledby="repair-title">
<div class="company-section-heading"><h2 id="repair-title">How ${name} became current again</h2><p>${day(t.staleFrom)} to ${day(t.publishedAt)} ${t.publishedAt.getUTCFullYear()}. Past the limit for ${past} hours. From the first alarm to the repaired site: ${alarmed} hours.</p></div>
<ol class="bench-phases">
${steps}
</ol>
<div class="company-prose lab-repair-honest"><p><strong>This was not automatic.</strong> The alarm runs by itself, but it only reports. A person started the session that did the rest.</p><p><strong>This repair did not change the merge check.</strong> It only got the waiting update merged. Correcting the check that refused it is separate work.</p><p><strong>The alarm is stricter than this page.</strong> It reports a daily lab after 24 hours, this page after ${staleAfterHours}. So a lab can be current here while the alarm still names it.</p>${again}<p class="lab-source">What you can check: the run times in <a href="../../data/labs/${escape(t.lab)}/record.json">${name}'s record</a>, the update and its merge on GitHub, and the public runs: <a href="${REPO}/actions/runs/51562528356">the first alarm</a>, <a href="${REPO}/actions/runs/51771607208">the first alarm that names the lab</a> and <a href="${REPO}/actions/runs/51795259915">the publishing of the repaired site</a>. What you cannot check: the cancelled job on our own systems, the refusals and the review, because those systems are private.</p></div>
</section>`;
}
