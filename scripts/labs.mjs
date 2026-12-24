// Labs: long-running projects people follow and take part in (mission rnd-labs-human-first-1024, vision-plan bundle 2).
// Lab 01 is the agent space. scripts/build.mjs calls renderLabs() after it copies site/ to dist/ and writes, into dist/
// only (nothing rendered is committed):
//   labs/index.html               the Labs index, from site/labs/index.html (<!--LABS_LIST-->)
//   labs/agent-space/index.html   the lab page, from site/labs/agent-space/index.html (<!--LAB_*--> markers)
//   labs/agent-space/feed.xml     an Atom feed with one entry per dispatch
//   labs/brain-bench/index.html   Lab 02's page, rendered by scripts/brain-bench.mjs
//   labs/rogue/index.html         Lab 05's page, rendered by scripts/lab-rogue.mjs
//   labs/review/index.html        Lab 06's page, rendered by scripts/lab-review.mjs
//   labs/link-safety/index.html   Lab 07's page, rendered by scripts/lab-link-safety.mjs
//   labs/red-build/index.html     Lab 08's page, rendered by scripts/lab-red-build.mjs
//   labs/measured-blind/index.html  Lab 13's page, rendered by scripts/lab-measured-blind.mjs
//   labs/talk-leak/index.html     Lab 09's page, rendered by scripts/lab-talk-leak.mjs
//   labs/strangers/index.html     Lab 12's page, rendered by scripts/lab-strangers.mjs
//   labs/ai-jury/index.html       Lab 14's page, rendered by scripts/lab-ai-jury.mjs
//   labs/freefall/index.html      Lab 15's page, rendered by scripts/lab-freefall.mjs
//   labs/guard-attacks/index.html Lab 16's page, rendered by scripts/lab-guard-attacks.mjs
//   labs/same-model-harness/index.html  Lab 11's page, rendered by scripts/lab-same-model-harness.mjs
// Lab 01's "How this site got built" section comes from site/data/labs/delivery/odin-rnd.json (scripts/lab-delivery.mjs);
// its "This week in Lab 01" section from that record, the story record and the dispatches (scripts/lab-week.mjs).
// The lab's words come from site/data/labs/agent-space.json; under site/data/labs/agent-space/, its films from films.json
// (scripts/lab-films.mjs), Dispatch #2 from outage.json (scripts/lab-outage.mjs), the space's own measurements from telemetry.json (scripts/lab-telemetry.mjs), the counts of
// its published records from counts.json (scripts/lab-counts.mjs), "The hard parts" from
// hard-parts.json (readHardParts); its dispatches from
// site/data/labs/agent-space/dispatches/<session>.json, as scripts/lab-dispatch-publish.mjs writes them. Every dispatch
// must match scripts/schemas/odin-lab-dispatch.schema.json and pass the publisher's screen again, or the build fails.
// Until a screened session exists there is no dispatch, and the page says the first session is being recorded.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatchProblems, isLabLink, screenHits, screenTree, urlProblems } from './lab-dispatch-publish.mjs';
import { readDelivery, renderDelivery } from './lab-delivery.mjs';
import { readFilms, renderFilms } from './lab-films.mjs';
import { PROGRESS_FILE, readProgress, renderProgress, renderProgressHero } from './lab-progress.mjs';
import { readTelemetry, renderTelemetry } from './lab-telemetry.mjs';
import { readCounts, renderCounts } from './lab-counts.mjs';
import { readEngineHistory } from './lab-engine-history.mjs';
import { STORY_PAGE, readMilestones, renderStoryLink, storyValues } from './lab-milestones.mjs';
import { readFitMap, readQuestionSet, renderFitMap } from './lab-fit-map.mjs';
import { readTiles, renderTile } from './lab-tiles.mjs';
import { renderFlow } from './lab-flow.mjs';
import { withLabRuns } from './lab-runs.mjs';
import { withLabHealth } from './lab-health.mjs';
import { PROOFS_PAGE, proofAnchor, proofProblems, renderProofs, SOURCE_KIND, sourceKind } from './lab-proofs.mjs';
import { NOTES as BENCH_NOTES, renderBench } from './brain-bench.mjs';
import { checkWeekFreshness, renderWeekSection, weekOf } from './lab-week.mjs';
import { DECISIONS_FILE, DECISIONS_PAGE, decisionValues, readDecisions } from './lab-decisions.mjs';
import { ROGUE_RECORD, renderRogue } from './lab-rogue.mjs';
import { REVIEW_RECORD, renderReview } from './lab-review.mjs';
import { LINK_RECORD, renderLinkSafety } from './lab-link-safety.mjs';
import { RED_RECORD, renderRedBuild } from './lab-red-build.mjs';
import { BLIND_RECORD, renderMeasuredBlind } from './lab-measured-blind.mjs';
import { TALK_RECORD, renderTalkLeak } from './lab-talk-leak.mjs';
import { STRANGERS_RECORD, renderStrangers } from './lab-strangers.mjs';
import { JURY_RECORD, renderAiJury } from './lab-ai-jury.mjs';
import { FREEFALL_RECORD, renderFreefall } from './lab-freefall.mjs';
import { GUARD_RECORD, renderGuardAttacks } from './lab-guard-attacks.mjs';
import { SMH_RECORD, renderSameModelHarness } from './lab-same-model-harness.mjs';
import { readOutage, renderOutage } from './lab-outage.mjs';
import { filmSources } from './film-sources.mjs';

// The site this repository publishes, where Lab 02 is required.
const REPO_SITE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'site');
export const SITE_URL = 'https://odin-labs-ai.github.io/odin-rnd/';
export const LAB_FILE = 'data/labs/agent-space.json';
export const DISPATCH_DIR = 'data/labs/agent-space/dispatches';
export const HARD_PARTS_FILE = 'data/labs/agent-space/hard-parts.json';
// Where a follow link may point: exactly these hosts (on github.com only this lab's repository, on www.instagram.com only a
// profile-shaped link, https://www.instagram.com/<handle>/). Anything else is refused.
export const FOLLOW_HOSTS = ['www.linkedin.com', 'linkedin.com', 'www.reddit.com', 'reddit.com', 'x.com', 'twitter.com', 'github.com', 'www.instagram.com'];

const escape = v => String(v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const time = date => `<time datetime="${escape(date)}">${escape(new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }))}</time>`;

/** The lab's words, checked for shape: a follow link is a real URL or null ("coming soon"), never a placeholder. */
export function readLab(root = 'site') {
  const lab = JSON.parse(readFileSync(join(root, LAB_FILE), 'utf8'));
  const problems = [];
  if (lab.format !== 'odin-lab' || lab.version !== 1 || lab.slug !== 'agent-space') problems.push('not odin-lab v1 for agent-space');
  for (const key of ['label', 'title', 'oneLine', 'whyItMatters', 'boundary', 'comingSoon']) if (typeof lab[key] !== 'string' || !lab[key]) problems.push(`${key} is missing`);
  for (const key of ['whatItIs', 'howItWorks']) if (!Array.isArray(lab[key]) || !lab[key].length || !lab[key].every(line => typeof line === 'string' && line)) problems.push(`${key} is missing`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(lab.since ?? '')) problems.push('since is not a date');
  if (!/^https:\/\/github\.com\/odin-labs-ai\/odin-rnd\/issues\/new\?template=ask-the-agents\.yml$/.test(lab.ask?.url ?? '')) problems.push('ask.url is not the ask-the-agents form');
  if (!Array.isArray(lab.follow) || !lab.follow.length) problems.push('follow is missing');
  // A follow link is null ("coming soon") or a URL on FOLLOW_HOSTS whose host, path and query pass the screen.
  for (const [i, link] of (lab.follow ?? []).entries()) {
    if (link.url !== null) problems.push(...urlProblems(link.url, FOLLOW_HOSTS).map(reason => `follow/${i}/url: ${reason}`));
  }
  problems.push(...urlProblems(lab.ask?.url, ['github.com'], { templates: true }).map(reason => `ask/url: ${reason}`));
  // Every other string is screened as page text (the URLs above were screened as URLs).
  const { ask: { url: askUrl, ...ask } = {}, follow = [], ...words } = lab;
  problems.push(...screenTree({ ...words, ask, follow: follow.map(({ url, ...rest }) => rest) }, LAB_FILE));
  if (problems.length) throw new Error(`${LAB_FILE}:\n  ${problems.join('\n  ')}`);
  return lab;
}

/**
 * "The hard parts" (site/data/labs/agent-space/hard-parts.json): what makes the answers checkable, each part linked to
 * the record it stands on — its own page (#anchor, which must land on something there), this lab's repository, or a lab
 * record this site publishes. Its words pass the publisher's screen. Null when there is none.
 */
export function readHardParts(root = 'site') {
  if (!existsSync(join(root, HARD_PARTS_FILE))) return null;
  const record = JSON.parse(readFileSync(join(root, HARD_PARTS_FILE), 'utf8'));
  const problems = [];
  if (record.format !== 'odin-lab-hard-parts' || record.version !== 1 || record.lab !== 'agent-space') problems.push('not odin-lab-hard-parts v1 for agent-space');
  if (!Array.isArray(record.parts) || !record.parts.length) problems.push('parts is missing');
  for (const [i, part] of (record.parts ?? []).entries()) {
    if (typeof part.title !== 'string' || !part.title || typeof part.text !== 'string' || !part.text) problems.push(`parts/${i}: a title and a text are required`);
    if (!Array.isArray(part.links) || !part.links.length) problems.push(`parts/${i}/links: link the record it stands on`);
    for (const [j, link] of (part.links ?? []).entries()) {
      const href = link?.href, at = `parts/${i}/links/${j}/href`;
      if (typeof link?.label !== 'string' || !link.label) problems.push(`parts/${i}/links/${j}/label is missing`);
      if (typeof href !== 'string') { problems.push(`${at}: missing`); continue; }
      if (/^#[a-z0-9][a-z0-9-]*$/.test(href)) continue;
      if (/^https:/.test(href) ? !isLabLink(href) : !/^data\/labs\/agent-space\/[a-z0-9/-]+\.json$/.test(href) || !existsSync(join(root, href))) problems.push(`${at}: not this page, this lab's repository or a published lab record`);
      // Being a path, it is not refused as a path; it may still carry no restricted name or place.
      problems.push(...screenHits(href).filter(hit => !/^a (file path|link to)/.test(hit.reason)).map(hit => `${at}: ${hit.reason}`));
    }
  }
  const { parts = [], ...rest } = record;
  problems.push(...screenTree({ ...rest, parts: parts.map(({ links = [], ...part }) => ({ ...part, links: links.map(link => ({ label: link?.label })) })) }, HARD_PARTS_FILE));
  if (problems.length) throw new Error(`${HARD_PARTS_FILE}:\n  ${problems.join('\n  ')}`);
  return record;
}

/** Every committed dispatch, newest first; the build fails on one that does not match the schema or the screen. */
export function readDispatches(root = 'site') {
  const dir = join(root, DISPATCH_DIR);
  if (!existsSync(dir)) return [];
  const dispatches = [];
  const problems = [];
  for (const name of readdirSync(dir).filter(name => !name.startsWith('.')).sort()) {
    const file = `${DISPATCH_DIR}/${name}`;
    if (!name.endsWith('.json')) { problems.push(`${file}: only <session>.json files belong here`); continue; }
    const dispatch = JSON.parse(readFileSync(join(root, file), 'utf8'));
    // The publisher's own checks, run again: a hand-written dispatch fails the build exactly as it fails to publish.
    problems.push(...dispatchProblems(dispatch, file, root));
    if (dispatch.session !== name.slice(0, -'.json'.length)) problems.push(`${file}: the file name is not its session`);
    dispatches.push(dispatch);
  }
  if (problems.length) throw new Error(`Lab dispatches refused:\n  ${problems.join('\n  ')}`);
  return dispatches.sort((a, b) => b.date.localeCompare(a.date) || b.session.localeCompare(a.session));
}

/** Where an answer came from, in the words its card on the page uses (one map, defined in scripts/lab-proofs.mjs). */
export { SOURCE_KIND, sourceKind };

// Headings nest: Dispatches (h2) > the latest session (h3) > its questions (h4); Earlier sessions (h3) > a session (h4) > its questions (h5).
function dispatchCards(dispatch, level, proofs = false) {
  // With the proof-card explorer published, each card's evidence id links to that proof's entry.
  const evidence = q => proofs ? `<a href="proofs/#${escape(proofAnchor(q.evidence))}"><code>evidence ${escape(q.evidence)}</code></a>` : `<code>evidence ${escape(q.evidence)}</code>`;
  return dispatch.questions.map(q => `<article class="lab-card"><p class="lab-card-to">Asked ${escape(q.to)}${q.followUp ? ', as a follow-up' : ''}</p><h${level} class="lab-card-question">${escape(q.text)}</h${level}><p class="lab-card-answer">${escape(q.answer)}</p>${q.why ? `<p class="lab-card-why"><strong>Why:</strong> ${escape(q.why)}</p>` : ''}<p class="lab-card-source"><span>${escape(sourceKind(q.source))}</span>${evidence(q)}</p><p class="lab-card-why">This card records the answer and its cited source; it does not verify the answer.</p></article>`).join('');
}

function dispatchBlock(dispatch, up, latest, proofs, previous) {
  const heading = latest ? 'h3' : 'h4', card = latest ? 4 : 5;
  // The same-directory -1280.webp sibling is used for video posters; <video poster> has no responsive srcset.
  const poster = dispatch.poster.replace(/\.(png|jpe?g)$/i, '-1280.webp');
  return `<article class="lab-dispatch${latest ? ' lab-dispatch-latest' : ''}" id="${escape(dispatch.session)}"><${heading}>Session of ${time(dispatch.date)}</${heading}><figure class="lab-dispatch-media"><video controls preload="none" playsinline loading="lazy" poster="${up}${escape(poster)}" aria-label="Recorded session of the agent space, ${escape(dispatch.date)}: the agents answer the questions below">${filmSources(up, dispatch.clip.src)}</video><figcaption>Recorded during the session, no sound.${previous ? ` A re-run of the <a href="#${escape(previous.session)}">${time(previous.date)} question set</a>.` : ''}${dispatch.source.treatment ? ` ${escape(dispatch.source.treatment.note)}` : ''}</figcaption></figure><div class="lab-cards">${dispatchCards(dispatch, card, proofs)}</div></article>`;
}

/** The dispatches section: the latest first with its recording and cards, older ones below; or the first-session note. */
export function renderDispatches(lab, dispatches, up = '../../', { proofs = false } = {}) {
  if (!dispatches.length) return `<div class="lab-empty" id="no-dispatch"><p class="technical">NO DISPATCH YET</p><p>${escape(lab.comingSoon)}</p></div>`;
  // Arrays, not objects, so key order cannot matter; spacing and an absent versus false followUp are normalised too.
  const questionSets = dispatches.map(d => JSON.stringify(d.questions.map(q => [q.to, String(q.text ?? '').replace(/\s+/g, ' ').trim(), Boolean(q.followUp)])));
  const blocks = dispatches.map((d, i) => {
    const previous = dispatches.find((other, j) => other.date < d.date && questionSets[j] === questionSets[i]);
    return dispatchBlock(d, up, i === 0, proofs, previous);
  });
  return blocks[0] + (blocks.length > 1 ? `<div class="lab-older"><h3>Earlier sessions</h3>${blocks.slice(1).join('')}</div>` : '');
}

export function renderFollow(lab) {
  const items = lab.follow.map(link => link.url
    ? `<li><a href="${escape(link.url)}">${escape(link.channel)} <span aria-hidden="true">↗</span></a></li>`
    : `<li><span class="lab-soon">${escape(link.channel)}</span> <span class="technical">COMING SOON</span></li>`);
  items.push('<li><a href="feed.xml">Feed (Atom)</a></li>');
  return `<ul class="lab-follow">${items.join('')}</ul>`;
}

export function renderIntro(lab) {
  return `<span class="technical">${escape(lab.label.toUpperCase())} · ${escape(lab.title.toUpperCase())}</span><h1 id="lab-title">${escape(lab.title)}.</h1><p class="company-lead">${escape(lab.oneLine)}</p><div class="company-actions"><a class="button button-primary" id="ask-the-agents" href="${escape(lab.ask.url)}">${escape(lab.ask.label)}</a><a href="#follow">Follow the lab</a></div><p class="lab-ask-note">${escape(lab.ask.note)}</p>`;
}

export function renderAbout(lab) {
  return `${lab.whatItIs.map(line => `<p>${escape(line)}</p>`).join('')}<h3>Why it matters</h3><p>${escape(lab.whyItMatters)}</p><h3>How a question becomes a dispatch</h3><ol class="lab-steps">${lab.howItWorks.map(line => `<li>${escape(line)}</li>`).join('')}</ol><p class="lab-boundary">${escape(lab.boundary)}</p>`;
}

// Lab 03's "What it is.": the lab in plain words, then how it runs (scripts/lab-flow.mjs). Every count comes from the
// published result record (data/failover/results.json, its pin checked by readTiles), each database's name from
// that record's own summary, and the decision rule's margin and pair count from the frozen fault-verdict line of the
// published pre-registration beside it (data/failover/preregistration.json, pinned by scripts/ledger-publish.mjs);
// nothing here is typed. An open question the record carries is shown, or the build fails: never silently dropped. The record's own wording rules bind it: there is no overall winner unless one database
// fits every compared scenario; a database's timing fits are split by the metric each compared (write outage or
// acknowledgement gap), never all called outage; a gate-only fit is a fit by the gate, not by time; and the strict
// PostgreSQL acknowledgements are an open question, never equal two-copy durability.
const FAILOVER_METRIC = { outage: 'write outage', ack_gap: 'acknowledgement gap' };
const FAILOVER_RULE = /≥ (\d+) % shorter than the other arm's compared variant in ≥ (\d+) of (\d+) paired repetitions, with the same direction in the reproduction \(the median of its \d+ paired differences has the same sign\)/;
const PART = { 50: 'a half', 25: 'a quarter', 20: 'a fifth', 10: 'a tenth' };
export function renderFailoverAbout(result, prereg) {
  const name = key => {
    const hit = result.summary.match(new RegExp(`\\b(${key}\\w*)`, 'i'));
    if (!hit) throw new Error(`data/failover/results.json: the summary names no ${key}`);
    return hit[1];
  };
  const fmt = n => n.toLocaleString('en-GB');
  const arms = ['mongodb', 'postgres'].map(key => ({ key, name: name(key) }));
  const [mongo, pg] = arms;
  const compared = Object.values(result.verdict.scenarios).filter(row => row.labelled_fault === false);
  const C = compared.length;
  for (const arm of arms) {
    arm.rows = compared.filter(row => row.verdict === `${arm.key}-fits`);
    arm.gateOnly = arm.rows.filter(row => row.basis === 'gate-only').length;
    arm.byMetric = Object.entries(Object.groupBy(arm.rows.filter(row => row.basis !== 'gate-only'), row => row.compared_metric)).map(([metric, rows]) => {
      if (!FAILOVER_METRIC[metric]) throw new Error(`data/failover/results.json: no words for the compared metric ${metric}`);
      return `${rows.length} on ${FAILOVER_METRIC[metric]}`;
    });
  }
  const overall = arms.find(arm => arm.rows.length === C);
  const { countedCells, steadyCells, totals, strictAckCells } = result.recount;
  const all = Object.values(totals);
  const cells = all.reduce((k, t) => k + t.cells, 0), acked = all.reduce((k, t) => k + t.acknowledged, 0), lost = all.reduce((k, t) => k + t.lostAcknowledged, 0);
  const reps = new Set(compared.flatMap(row => Object.values(row.pairs).map(list => list.length)));
  const rounds = new Set(compared.map(row => Object.keys(row.pairs).length));
  const repeats = reps.size === 1 && rounds.size === 1 ? `, each repeated ${[...reps][0]} times in each of ${[...rounds][0]} rounds` : '';
  // The rule as frozen: the margin and the pair count read from the pre-registration's fault-verdict line, never typed.
  const rule = prereg?.prereg?.sections?.flatMap(section => section.lines ?? []).find(line => line.startsWith('**A fault verdict**'))?.match(FAILOVER_RULE);
  if (!rule) throw new Error('data/failover/preregistration.json: no frozen fault-verdict rule with a margin and a pair count');
  const [, margin, need, of] = rule.map(Number);
  if (!(reps.size === 1 && [...reps][0] === of)) throw new Error(`data/failover/results.json: the frozen rule counts ${of} paired runs, the record's rounds hold ${[...reps].join(', ')}`);
  const marginWords = PART[margin] ?? `${margin} per cent`;
  const fitText = arm => [...arm.byMetric, ...(arm.gateOnly ? [`${arm.gateOnly} where only it passed the checks`] : [])].join(', ');
  // The open strict-ack question: shown whenever the record holds strict acknowledgements. It fails closed: a run that
  // is not PostgreSQL's, or no limit that names these acknowledgements (their count, an empty standby list, two-copy
  // safety not established), stops the build rather than letting the open lane vanish. The other way round too: a
  // record without its list of strict-ack runs, or with an empty list while a limit still names the empty standby list
  // or something not established, stops the build; the lane is never dropped because the list went missing.
  if (!Array.isArray(strictAckCells)) throw new Error('data/failover/results.json: recount.strictAckCells is missing, so the open strict-ack question cannot be shown or ruled out');
  const openLimit = result.limits.find(l => /synchronous_standby_names|not established/.test(l));
  if (strictAckCells.length === 0 && openLimit) throw new Error(`data/failover/results.json: a limit names an open question (${openLimit.slice(0, 60)}…) but recount.strictAckCells lists no runs`);
  const strictAcks = strictAckCells.reduce((k, c) => k + c.acks, 0);
  const strictOpen = strictAckCells.length > 0;
  if (strictOpen) {
    const notPg = strictAckCells.filter(c => !c.cell.startsWith('pg-')).map(c => c.cell);
    if (notPg.length) throw new Error(`data/failover/results.json: strict acknowledgements in runs that are not PostgreSQL's: ${notPg.join(', ')}`);
    // The diagram says PostgreSQL "named no standby copy": the limit must say the list was empty, in those words
    // (pool row e12ccb33); "was not empty", or no word on its state, refuses the build.
    if (!result.limits.some(l => l.includes(`${fmt(strictAcks)} acknowledgements in ${strictAckCells.length} counted cells`) && /\bsynchronous_standby_names was empty\b/.test(l) && !/synchronous_standby_names was not empty/.test(l) && /not established/.test(l))) {
      throw new Error(`data/failover/results.json: no limit names the ${fmt(strictAcks)} strict acknowledgements in ${strictAckCells.length} runs, with synchronous_standby_names empty, as not established`);
    }
  }
  const lostWords = lost === 0 ? `Neither database lost a write it had confirmed, in any of the ${fmt(cells)} counted runs.` : `${fmt(lost)} confirmed writes were lost across the ${fmt(cells)} counted runs.`;
  const outcome = overall ? `${escape(overall.name)} fits every compared scenario.` : 'There is no overall winner.';
  const prose = `<p>A company's apps keep writing to one main database server. If that server fails, are the writes it said were saved still there, and how soon can the company write again? This lab put that question to ${escape(mongo.name)} and ${escape(pg.name)}.</p>`
    + `<p>We ran each database as a small group of servers. In ${fmt(countedCells - steadyCells)} of the ${fmt(countedCells)} counted runs we disrupted the main server on purpose in the middle of the work; in the other ${fmt(steadyCells)} we left it alone. Then we counted what happened.</p>`
    + `<p>A rule written down before anything ran decides each scenario. First, a database must keep every confirmed write and pass its other checks; if only one database does, that one fits. If both do, one fits only when its break in confirmed writes is clearly shorter (by at least ${marginWords}, a margin fixed in advance) in at least ${need} of ${of} paired runs of a first round, and still shorter on the middle value of a second round of runs. Otherwise both fit.</p>`
    + `<p>${lostWords} ${arms.map(arm => `${escape(arm.name)} fits ${arm.rows.length} of ${C} compared scenarios${arm.rows.length ? ` (${escape(fitText(arm))})` : ''}`).join('; ')}. ${outcome}${strictOpen ? ' Some questions stay open; the last lane below shows one of them, and the record\'s limits name the rest.' : ''}</p>`;
  const fits = arm => ({ title: `${arm.name} fits ${arm.rows.length} of ${C}`, body: fitText(arm) || 'no compared scenario' });
  const flow = renderFlow({
    caption: `How it works: ${fmt(countedCells)} counted runs, ${C} compared fault scenarios, judged by a rule fixed in advance`,
    source: [
      { title: `${fmt(countedCells)} counted runs`, body: `${fmt(countedCells - steadyCells)} fault runs, ${fmt(steadyCells)} steady runs` },
      { title: `${mongo.name} and ${pg.name}`, body: `the same ${C} compared fault scenarios${repeats}` },
    ],
    lanes: [
      { label: 'Were confirmed writes kept?', nodes: [
        { title: `${fmt(acked)} confirmed writes`, body: `counted in ${fmt(cells)} runs` },
        { title: lost === 0 ? 'None lost' : `${fmt(lost)} lost`, body: lost === 0 ? 'on either database' : 'see the result record', tone: lost === 0 ? 'good' : 'bad' },
      ] },
      { label: 'Which fits each compared scenario, by the rule fixed in advance', nodes: [fits(mongo), fits(pg), { title: overall ? `${overall.name} fits every one` : 'No overall winner', body: `${C} compared scenarios` }] },
      ...(strictOpen ? [{ label: 'Still open', nodes: [
        { title: `${fmt(strictAcks)} confirmed writes in ${strictAckCells.length} runs`, body: `${pg.name} in strict mode confirmed them while it named no standby copy` },
        { title: 'Equal two-copy safety not established', body: 'whether a second copy existed then is unresolved' },
      ] }] : []),
    ],
  });
  return `${prose}${flow}`;
}

/** The hard parts: what makes the answers checkable, each linked to the record it stands on. */
export function renderHardParts(record, up = '../../') {
  if (!record) return '<p class="lab-none">Written up with the next session.</p>';
  const href = h => h.startsWith('#') || h.startsWith('https:') ? h : `${up}${h}`;
  return `<div class="lab-hard">${record.parts.map(part => `<article class="lab-hard-part"><h3>${escape(part.title)}</h3><p>${escape(part.text)}</p><ul class="lab-hard-links">${part.links.map(link => `<li><a href="${escape(href(link.href))}">${escape(link.label)}${link.href.startsWith('https:') ? ' <span aria-hidden="true">↗</span>' : ''}</a></li>`).join('')}</ul></article>`).join('')}</div>`;
}

export function renderLabsList(lab, dispatches) {
  const latest = dispatches[0] ? `Latest session: ${time(dispatches[0].date)}.` : 'The first session is being recorded.';
  return `<a class="lab-tile" href="agent-space/"><span class="technical">${escape(lab.label.toUpperCase())}</span><h2>${escape(lab.title)}</h2><p>${escape(lab.oneLine)}</p><p class="lab-tile-status">${latest}</p></a>`;
}

const xml = v => escape(v).replaceAll("'", '&apos;');

/** The Atom feed: one entry per dispatch, newest first. Its time is the latest dispatch's date, so a rebuild with no new dispatch writes the same bytes. */
export function renderFeed(lab, dispatches) {
  const page = `${SITE_URL}labs/agent-space/`;
  const updated = `${dispatches[0]?.date ?? lab.since}T00:00:00Z`;
  const entries = dispatches.map(d => `<entry><id>${page}#${xml(d.session)}</id><title>${xml(`${lab.title}: session of ${d.date}`)}</title><updated>${d.date}T00:00:00Z</updated><link rel="alternate" type="text/html" href="${page}#${xml(d.session)}"/><summary>${xml(d.questions.map(q => q.text).join(' · '))}</summary></entry>`).join('');
  return `<?xml version="1.0" encoding="utf-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom"><id>${page}</id><title>${xml(`Odin Labs R&D · ${lab.label}: ${lab.title}`)}</title><subtitle>${xml(lab.oneLine)}</subtitle><updated>${updated}</updated><link rel="self" type="application/atom+xml" href="${page}feed.xml"/><link rel="alternate" type="text/html" href="${page}"/><author><name>Odin Labs R&amp;D</name></author>${entries}</feed>\n`;
}

/** The explorer page, refused on any problem proofProblems finds (a field not the published text, a missing entry, the screen). */
function checkedProofs(html, dispatches) {
  const problems = proofProblems(html, dispatches);
  if (problems.length) throw new Error(`Proof-card explorer refused:\n  ${problems.join('\n  ')}`);
  return html;
}

// Lab 01's top figure before the progress record existed: a still from the first build, kept for a root without one.
const EARLIER_HERO = '<figure class="lab-hero-media"><img src="../../assets/agent-space/agent-space-overview.jpg" width="1280" height="720" alt="The Odin agent space: agents in their own spots in a small 3D world."><figcaption>From an earlier recording, also on <a href="../../#agent-space">the home page</a>.</figcaption></figure>';

function requireRenderedTilePages(tiles, pages) {
  for (const tile of tiles) {
    const detailPage = `labs/${tile.experiment}/index.html`;
    if (!pages[detailPage]) throw new Error(`${detailPage}: checked tile has no rendered page`);
  }
}

/** The rendered Labs pages and feed, keyed by their dist/ path. */
export function renderLabPages(root = 'site', { requireBench = resolve(root) === REPO_SITE, now = new Date() } = {}) {
  const lab = readLab(root);
  const dispatches = readDispatches(root);
  const films = readFilms(root), telemetry = readTelemetry(root), counts = readCounts(root), hardParts = readHardParts(root);
  // Lab 02's page is required on the site this repository publishes: its words missing refuse the build, as a missing
  // tile does (scripts/lab-tiles.mjs). Another root (a test fixture) renders it only when it carries its files. Checked
  // before Lab 01's progress below so a fixture missing both files is refused with its own Lab 02 test's error, not
  // shadowed by Lab 01's (both are independent required-file gates; their order has no effect on the real site, where
  // neither is ever missing).
  if (requireBench && !existsSync(join(root, BENCH_NOTES))) throw new Error(`Lab 02 is required on the published site: ${BENCH_NOTES} is missing`);
  // Lab 01's progress (scripts/lab-progress.mjs): the hero film and "How far it came". Required on the published site, as
  // Lab 05's record is; a fixture without it keeps the earlier still at the top and says the steps are not published.
  if (requireBench && !existsSync(join(root, PROGRESS_FILE))) throw new Error(`Lab 01's progress is required on the published site: ${PROGRESS_FILE} is missing`);
  const progress = readProgress(root, films);
  const story = readMilestones(root, { now });
  const delivery = readDelivery(root);
  // The story page's template ships only with its record: without one, its markers would reach dist/ unfilled.
  if (!story && existsSync(join(root, STORY_PAGE))) throw new Error(`${STORY_PAGE}: the story page ships without its record (data/labs/agent-space/milestones.json)`);
  // The proof-card explorer: required on the published site (scripts/lab-proofs.mjs); a fixture renders it only when it
  // carries the template. Its page is checked field by field against the dispatches before it is returned.
  if (resolve(root) === REPO_SITE && !existsSync(join(root, PROOFS_PAGE))) throw new Error(`${PROOFS_PAGE}: the proof-card explorer is required on the published site`);
  const proofs = existsSync(join(root, PROOFS_PAGE));
  const bench = requireBench || existsSync(join(root, BENCH_NOTES)) ? renderBench(root) : { pages: {} };
  // Lab 05's page: required on the published site, as Lab 02's is; a fixture renders it only when it carries the record.
  if (requireBench && !existsSync(join(root, ROGUE_RECORD))) throw new Error(`Lab 05 is required on the published site: ${ROGUE_RECORD} is missing`);
  // Its dates are checked against the build's own clock (as Lab 01's engine history is), not a caller's `now`.
  const rogue = renderRogue(root);
  // Lab 06's page: required on the published site, as Lab 05's is; a fixture renders it only when it carries the record.
  if (requireBench && !existsSync(join(root, REVIEW_RECORD))) throw new Error(`Lab 06 is required on the published site: ${REVIEW_RECORD} is missing`);
  const review = renderReview(root);
  // Lab 07's page: required on the published site, as Lab 05's is; a fixture renders it only when it carries the record.
  if (requireBench && !existsSync(join(root, LINK_RECORD))) throw new Error(`Lab 07 is required on the published site: ${LINK_RECORD} is missing`);
  const linkSafety = renderLinkSafety(root);
  // Lab 08's page: required on the published site, as Lab 05's is; a fixture renders it only when it carries the record.
  if (requireBench && !existsSync(join(root, RED_RECORD))) throw new Error(`Lab 08 is required on the published site: ${RED_RECORD} is missing`);
  const redBuild = renderRedBuild(root);
  // Lab 13's page: required on the published site in the same way.
  if (requireBench && !existsSync(join(root, BLIND_RECORD))) throw new Error(`Lab 13 is required on the published site: ${BLIND_RECORD} is missing`);
  const blind = renderMeasuredBlind(root);
  // Lab 09's page: required on the published site, as Lab 05's is; a fixture renders it only when it carries the record.
  if (requireBench && !existsSync(join(root, TALK_RECORD))) throw new Error(`Lab 09 is required on the published site: ${TALK_RECORD} is missing`);
  const talkLeak = renderTalkLeak(root);
  // Lab 12's page: required on the published site in the same way.
  if (requireBench && !existsSync(join(root, STRANGERS_RECORD))) throw new Error(`Lab 12 is required on the published site: ${STRANGERS_RECORD} is missing`);
  const strangers = renderStrangers(root);
  // Lab 14's page: required on the published site in the same way.
  if (requireBench && !existsSync(join(root, JURY_RECORD))) throw new Error(`Lab 14 is required on the published site: ${JURY_RECORD} is missing`);
  const jury = renderAiJury(root);
  // Lab 15's page: required on the published site in the same way.
  if (requireBench && !existsSync(join(root, FREEFALL_RECORD))) throw new Error(`Lab 15 is required on the published site: ${FREEFALL_RECORD} is missing`);
  const freefall = renderFreefall(root);
  // Lab 16's page: required on the published site in the same way.
  const guardAttacks = renderGuardAttacks(root);
  if (requireBench && !Object.keys(guardAttacks.pages).length) throw new Error(`Lab 16 is required on the published site: ${GUARD_RECORD} is missing`);
  // Lab 11's page: required on the published site in the same way.
  if (requireBench && !existsSync(join(root, SMH_RECORD))) throw new Error(`Lab 11 is required on the published site: ${SMH_RECORD} is missing`);
  const sameModel = renderSameModelHarness(root);
  // A caller cannot turn off the published site's tile/page contract by passing requireBench: false.
  const requireTiles = resolve(root) === REPO_SITE || requireBench;
  const tiles = readTiles(root, { required: requireTiles });
  const failover = tiles.find(tile => tile.experiment === 'failover');
  const failoverPage = 'labs/failover/index.html';
  const hasFailoverPage = existsSync(join(root, failoverPage));
  if (requireTiles && hasFailoverPage && !failover) throw new Error(`${failoverPage}: template has no checked tile`);
  const failoverPrereg = failover?.links.filter(link => /pre-?registration/i.test(link.label) && /pre-?registration/i.test(link.href)) ?? [];
  if (failover && failoverPrereg.length !== 1) throw new Error(`${failoverPage}: expected one pre-registration link in the checked tile`);
  const embeddedFilms = new Set(progress?.steps.filter(step => step.kind === 'film-ref').map(step => step.film) ?? []);
  const fill = (template, values) => {
    let html = readFileSync(join(root, template), 'utf8');
    for (const [marker, value] of Object.entries(values)) {
      if (!html.includes(marker)) throw new Error(`${template}: ${marker} is missing`);
      html = html.replace(marker, () => value);
    }
    if (/<!--[A-Z_]+-->/.test(html)) throw new Error(`${template}: unresolved content marker`);
    // A hard part that links to its own page must land on something there.
    for (const part of template === 'labs/agent-space/index.html' ? hardParts?.parts ?? [] : []) for (const { href } of part.links) {
      if (href.startsWith('#') && !html.includes(` id="${href.slice(1)}"`)) throw new Error(`${HARD_PARTS_FILE}: the link ${href} lands on nothing on the page`);
    }
    return html;
  };
  const week = weekOf({ delivery, milestones: story, dispatches, proofs, now });
  const pages = {
    'labs/index.html': fill('labs/index.html', {
      // Lab 01's tile, then the experiment labs' tiles, Lab 02 then Lab 03 (scripts/lab-tiles.mjs gates them; the build
      // fails on a problem).
      '<!--LABS_LIST-->': renderLabsList(lab, dispatches) + tiles.map(tile => renderTile(tile)).join(''),
      // "Where each store fits": the vendored fit map (scripts/lab-fit-map.mjs gates it; the build fails on a problem).
      '<!--LABS_FIT_MAP-->': renderFitMap(readFitMap(root), '../', { questions: readQuestionSet(root) }),
    }),
    'labs/agent-space/index.html': fill('labs/agent-space/index.html', {
      '<!--LAB_INTRO-->': renderIntro(lab), '<!--LAB_ABOUT-->': renderAbout(lab),
      '<!--LAB_DISPATCHES-->': renderDispatches(lab, dispatches, '../../', { proofs }),
      // The link to the explorer, only when it is rendered (so it always lands on a page).
      '<!--LAB_PROOFS_LINK-->': proofs ? ' <a href="proofs/">Every proof card, in one place.</a>' : '', '<!--LAB_FOLLOW-->': renderFollow(lab),
      '<!--LAB_HERO_MEDIA-->': progress ? renderProgressHero(progress) : EARLIER_HERO, '<!--LAB_PROGRESS-->': progress ? renderProgress(progress, films) : '<p class="lab-none">The steps from the first build to now are not published yet.</p>',
      '<!--LAB_FILMS-->': renderFilms(films, '../../', embeddedFilms), '<!--LAB_OUTAGE-->': renderOutage(readOutage(root)), '<!--LAB_TELEMETRY-->': renderTelemetry(telemetry, { benchLink: existsSync(join(root, 'labs/brain-bench/index.html')), history: readEngineHistory(root) }), '<!--LAB_COUNTS-->': renderCounts(counts), '<!--LAB_HARD_PARTS-->': renderHardParts(hardParts),
      // "How this site got built": the delivery record (scripts/lab-delivery.mjs gates it; the build fails on a problem).
      '<!--LAB_DELIVERY-->': renderDelivery(delivery),
      // "This week in Lab 01": the seven days ending on the build's date, from the same records (scripts/lab-week.mjs).
      '<!--LAB_WEEK-->': renderWeekSection(week),
      // "How it was born": a link to the story page, empty while there is no milestones record (scripts/lab-milestones.mjs).
      '<!--LAB_STORY_LINK-->': renderStoryLink(story),
    }),
    // Lab 01's story: its own page, when the milestones record exists (its template ships in site/ only with it).
    ...(story ? { [STORY_PAGE]: fill(STORY_PAGE, storyValues(story)) } : {}),
    ...(proofs ? { [PROOFS_PAGE]: checkedProofs(fill(PROOFS_PAGE, { '<!--LAB_PROOFS-->': renderProofs(dispatches) }), dispatches) } : {}),
    'labs/agent-space/feed.xml': renderFeed(lab, dispatches),
    // Lab 03 is a continuing project even while it has a plan but no result. Its source links and status come from
    // the same checked tile as the index, so a later published amendment appears on both pages.
    ...(failover && hasFailoverPage ? { [failoverPage]: fill(failoverPage, {
      '<!--FAILOVER_PAGE_TITLE-->': escape(`${failover.label}: ${failover.title}`),
      '<!--FAILOVER_OG_TITLE-->': escape(`${failover.label}: ${failover.title}`),
      '<!--FAILOVER_META_DESCRIPTION-->': escape(`${failover.question} ${failover.status}.`),
      '<!--FAILOVER_OG_DESCRIPTION-->': escape(`${failover.question} ${failover.status}.`),
      '<!--FAILOVER_LABEL-->': escape(failover.label.toUpperCase()),
      '<!--FAILOVER_TITLE-->': escape(failover.title),
      '<!--FAILOVER_QUESTION-->': escape(failover.question),
      '<!--FAILOVER_STATUS-->': escape(failover.status),
      '<!--FAILOVER_RESULT_STATE-->': failover.kind === 'results'
        ? 'A result is published. Read its record and limits before treating it as a finding.'
        : 'No counted result is published yet. This is a plan, not a finding.',
      '<!--FAILOVER_HOW-->': escape(failover.how),
      // "What it is.": from the result record when the tile carries one (its pin already checked by readTiles), else the tile's plan.
      '<!--FAILOVER_ABOUT-->': failover.kind === 'results' ? renderFailoverAbout(JSON.parse(readFileSync(join(root, failover.record.href), 'utf8')), JSON.parse(readFileSync(join(root, dirname(failover.record.href), 'preregistration.json'), 'utf8'))) : `<p>${escape(failover.how)}</p>`,
      '<!--FAILOVER_PREREG_LINK-->': `<a href="../../${escape(failoverPrereg[0].href)}">${escape(failoverPrereg[0].label)}</a>.`,
      '<!--FAILOVER_LINKS-->': failover.links.filter(link => link.href !== failoverPrereg[0].href && link.href !== failoverPage).map(link => `<li><a href="../../${escape(link.href)}">${escape(link.label)}</a></li>`).join(''),
    }) } : {}),
    // "How we decide": the decision ledger, when its words ship (scripts/lab-decisions.mjs gates it; the build fails on a problem).
    ...(existsSync(join(root, DECISIONS_FILE)) ? { [DECISIONS_PAGE]: fill(DECISIONS_PAGE, decisionValues(readDecisions(root))) } : {}),
    ...bench.pages,
    ...rogue.pages,
    ...review.pages,
    ...linkSafety.pages,
    ...redBuild.pages,
    ...blind.pages,
    ...talkLeak.pages,
    ...strangers.pages,
    ...jury.pages,
    ...freefall.pages,
    ...guardAttacks.pages,
    ...sameModel.pages,
  };
  checkWeekFreshness(pages['labs/agent-space/index.html'], week);
  if (requireTiles) requireRenderedTilePages(tiles, pages);
  return pages;
}

/**
 * The rendered Labs pages and feeds, keyed by their dist/ path: the pages above, with each lab card's "runner · commit ·
 * record hash" and badge read from its record's runs (scripts/lab-runs.mjs; the build fails on a problem).
 */
export function renderLabs(root = 'site', options = {}) {
  // The runs' dates are checked against the build's own clock (as Lab 05's are), not a caller's `now`.
  // The health page reads the same freshness clock, after the runs are attached to each card.
  return withLabHealth(withLabRuns(renderLabPages(root, options), root), root);
}
