// The health page's two top sections: which daily labs are stale at this build, and one repair, step by step.
//
// "Stale now" comes from the same labHealth entries as the table below it, never from a typed list. The repair's times
// come from site/data/lab-repairs.json; each is public (the pull request, the alarm's report, the publish run) and its
// two run times must be in the lab's own published record. The ages and durations are computed here.
//
// The words describe one repair that a person started. If the record stops saying that, or says the underlying fix is
// live, the build stops until the words are rewritten.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { escape, realInstant } from './lab-kit.mjs';

export const REPAIRS_FILE = 'data/lab-repairs.json';
const HOUR = 3600000;
const REPO = 'https://github.com/odin-labs-ai/odin-rnd';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = d => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
const clock = d => d.toISOString().slice(11, 16);
const at = (d, { year = false } = {}) => `<time datetime="${d.toISOString().replace('.000Z', 'Z')}">${day(d)}${year ? ` ${d.getUTCFullYear()}` : ''}, ${clock(d)} UTC</time>`;
const hours = (from, to) => ((to - from) / HOUR).toFixed(1);
const labLink = e => `<a href="../../${escape(e.page)}">${escape(e.label)}: ${escape(e.title)}</a>`;

const TIMES = ['lastRunBefore', 'updateOfferedAt', 'firstAlarmAt', 'labNamedAt', 'mergedAt', 'publishedAt', 'newestRunAfter'];

/** The repair record, its times as Dates; null when the root carries none (a test fixture). Throws on any problem. */
export function readRepair(root, staleAfterHours) {
  const file = join(root, REPAIRS_FILE);
  if (!existsSync(file)) return null;
  const refuse = why => { throw new Error(`${REPAIRS_FILE}: ${why}`); };
  const { format, version, asOf, case: c } = JSON.parse(readFileSync(file, 'utf8'));
  if (format !== 'odin-lab-repairs' || version !== 1 || !c) refuse('not a version 1 repair record');
  if (c.startedBy !== 'a person' || c.underlyingFixLive !== false) refuse('the page says a person started this repair and the underlying fix is not live; rewrite the words first');
  if (!new RegExp(`^${REPO}/pull/\\d+$`).test(c.update ?? '')) refuse('update is not a pull request of this repository');
  const checked = realInstant(`${asOf}T00:00:00Z`) ?? refuse('asOf is not a real date');
  const t = Object.fromEntries(TIMES.map(k => [k, realInstant(c[k]) ?? refuse(`${k} is not a real time`)]));
  t.staleFrom = new Date(t.lastRunBefore.getTime() + staleAfterHours * HOUR);
  const order = ['lastRunBefore', 'staleFrom', 'updateOfferedAt', 'firstAlarmAt', 'labNamedAt', 'mergedAt', 'publishedAt'];
  order.slice(1).forEach((k, i) => { if (t[k] <= t[order[i]]) refuse(`${k} is not after ${order[i]}, as the page tells it`); });
  if (t.publishedAt - t.newestRunAfter > staleAfterHours * HOUR) refuse('the lab was not current when the site was published');
  const record = join(root, `data/labs/${c.lab}/record.json`);
  const runs = existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')).runs ?? [] : [];
  for (const k of ['lastRunBefore', 'newestRunAfter']) if (!runs.some(r => r.ranAt === c[k])) refuse(`${k} is not a run in ${c.lab}'s published record`);
  return { ...c, t, checked };
}

/** The daily labs past the limit at this build, or the plain sentence that there are none. */
export function renderStaleNow(entries, { now, staleAfterHours }) {
  const daily = entries.filter(e => e.cadence === 'daily');
  const stale = daily.filter(e => e.ageHours > staleAfterHours).sort((a, b) => b.ageHours - a.ageHours);
  const list = stale.map(e => `<li><p class="lab-badge" data-state="stale"><strong>Stale</strong> ${labLink(e)}</p><p>Last published run: ${at(new Date(e.latest))}, ${(e.ageHours / 24).toFixed(1)} days before this page was built. No cause and no repair is published for it yet.</p></li>`).join('');
  const head = stale.length ? `${stale.length} of ${daily.length} daily labs ${stale.length === 1 ? 'is' : 'are'} stale` : 'No daily lab is stale';
  return `<h2 id="stale-title">${head}</h2><p class="lab-source">When this page was built, ${at(now, { year: true })}. A daily lab is stale when its last published run is more than ${staleAfterHours} hours old.</p>${stale.length ? `<ul class="lab-stale-now">${list}</ul>` : ''}`;
}

/** The repair as four steps. Empty when the page is built for a moment before the repair was published. */
export function renderRepair(repair, entries, { now, staleAfterHours }) {
  if (!repair || now < repair.t.publishedAt) return '';
  const entry = entries.find(e => e.experiment === repair.lab);
  if (!entry) return '';
  const { t } = repair, name = escape(entry.label);
  const past = Math.round((t.publishedAt - t.staleFrom) / HOUR), alarmed = Math.round((t.publishedAt - t.firstAlarmAt) / HOUR);
  const steps = [
    ['Found', at(t.firstAlarmAt), `<p>A check that runs about every half hour reported that an update for ${name} had been waiting for 3 hours. The lab had passed the ${staleAfterHours}-hour limit on ${at(t.staleFrom)}.</p><p>The check kept reporting it. From ${at(t.labNamedAt)}, when we taught it to read each lab's age, it named the lab itself too. The repair came ${alarmed} hours after the first report. That is too slow.</p>`],
    ['The cause', `${day(new Date(t.lastRunBefore.getTime() + 24 * HOUR))} to ${day(t.labNamedAt)}`, `<p>The lab did run on 23 December, but the job that publishes its result was cancelled. So nothing new appeared, and the lab went past the limit.</p><p>The next update was offered on ${at(t.updateOfferedAt)}, already too late. Then our own merge check kept refusing it, because it could not read one log. That made the delay longer; it did not start it.</p>`],
    ['The repair', at(t.mergedAt), `<p>A person started an AI session. It worked out the cause, had the waiting update reviewed and got it merged: <a href="${escape(repair.update)}">the update on GitHub</a>, with the runs of 23 and 24 December.</p>`],
    ['The proof', at(t.publishedAt), `<p>The site was published again with ${name}'s run of ${at(t.newestRunAfter)}. That run was ${hours(t.newestRunAfter, t.publishedAt)} hours old at that moment, so the lab was current again.</p>`],
  ].map(([title, when, body], i) => `<li><span class="phase-number">${i + 1}</span><div><h3>${title}</h3><p class="lab-repair-when">${when}</p></div><div class="lab-repair-body">${body}</div></li>`).join('\n');
  const again = entry.ageHours > staleAfterHours ? `<p><strong>${name} is stale again.</strong> Since this repair, no newer run was published in time.</p>` : '';
  return `<section class="company-section company-width" id="repair" aria-labelledby="repair-title">
<div class="company-section-heading"><h2 id="repair-title">How ${name} became current again</h2><p>Past the limit for ${past} hours. From the first alarm to the repaired site: ${alarmed} hours.</p></div>
<ol class="bench-phases">
${steps}
</ol>
<div class="company-prose lab-repair-honest"><p><strong>This was not automatic.</strong> The alarm runs by itself, but it only reports. A person started the session that did the rest.</p><p><strong>The underlying fault was not fixed yet on ${day(repair.checked)} ${repair.checked.getUTCFullYear()}.</strong> On that day the merge check could still refuse an update for the same reason.</p><p><strong>A first step.</strong> We wrote <a href="${REPO}/blob/main/scripts/lab-stale-cause.mjs">a small read-only script</a> that names why a lab is behind, when public data shows it. Given the alarm of 25 December, 13:19 UTC, it names the waiting update for Lab 06 and says "cause not known" for Lab 13. It changes nothing, and a person has to start it.</p><p><strong>The alarm is stricter than this page.</strong> It reports a daily lab after 24 hours, this page after ${staleAfterHours}. So a lab can be current here while the alarm still names it, as ${name} was right after this repair.</p>${again}<p class="lab-source">What you can check: the run times in <a href="../../data/labs/${escape(repair.lab)}/record.json">${name}'s record</a>, the update and its merge on GitHub, and the public runs of <a href="${REPO}/actions/workflows/factory-staleness.yml">the alarm</a> and <a href="${REPO}/actions/workflows/publish.yml">the publishing job</a>. What you cannot check: the cancelled job, the refusals and the review, because those systems are private.</p></div>
</section>`;
}
