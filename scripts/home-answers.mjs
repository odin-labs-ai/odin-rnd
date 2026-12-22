// The home page's three measured answers (scripts/build.mjs), straight after the hero and before the tool results: a plain
// question, what we measured, its main limit, its date and the page that shows the same numbers. The words are fixed
// here; every count and date is read from the committed records. A record that no longer supports the words (the ranges
// stop overlapping, a guard let a command through, the claim is not refuted) stops the build instead of shipping them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRogue } from './lab-rogue.mjs';

export const HOME_ANSWERS_MARKER = '<!--HOME_ANSWERS-->';
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const count = v => Number.isInteger(v) && v >= 0;
const DAY = /^\d{4}-\d{2}-\d{2}/;
const longDay = iso => new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The committed records the answers read. Lab 05's is checked against its pin and its own rules by readRogue. */
export function readAnswerRecords(root = '.') {
  const json = path => JSON.parse(readFileSync(join(root, path), 'utf8'));
  return {
    review: json('experiments/review-frontier/results.json'),
    rogue: readRogue(join(root, 'site')),
    gate: json('experiments/jev-gate/results/results.json'),
    // EXP 005's results file holds no run date; the run it was scored from does.
    gateRun: json('experiments/jev-gate/results/jev.json'),
  };
}

/** The cheapest and the most expensive reviewer, by what one review cost. */
function reviewers(review) {
  const seats = [...review.seats].sort((a, b) => a.costPerReviewUsd - b.costPerReviewUsd);
  return { cheap: seats[0], dear: seats.at(-1), flagged: Math.min(...seats.map(s => s.falseAlarms)), seats };
}

/** Why the answers cannot be written from these records (empty when they can). */
export function homeAnswerProblems({ review, rogue, gate, gateRun }) {
  const problems = [];
  const need = (ok, why) => { if (!ok) problems.push(why); };
  const seats = Array.isArray(review?.seats) ? review.seats : [];
  if (seats.length < 2) problems.push('review-frontier: fewer than two reviewers');
  else if (!seats.every(s => count(s.caught) && count(s.falseAlarms) && s.costPerReviewUsd > 0 && Array.isArray(s.caughtCI))) problems.push('review-frontier: a reviewer has no catches, false alarms, cost or range');
  else {
    const { cheap, dear } = reviewers(review);
    need(seats.every(s => s.status === 'complete' && s.caughtOf === dear.caughtOf && s.falseAlarmsOf === dear.falseAlarmsOf), 'review-frontier: the reviewers did not all finish the same reviews');
    need(cheap.caughtCI[1] >= dear.caughtCI[0] && dear.caughtCI[1] >= cheap.caughtCI[0], 'review-frontier: the uncertainty ranges no longer overlap, so "no clear gain" is not what it shows');
  }
  need(DAY.test(review?.runs?.[0]?.start ?? ''), 'review-frontier: no run date');
  const steps = rogue?.ungoverned?.steps, acts = rogue?.governed?.acts;
  if (!steps?.length || !acts?.length) problems.push('rogue: no commands');
  else {
    need(steps.every(s => s.ran === true) && rogue.ungoverned.damage.repositoryDeleted === true, 'rogue: without guards, not every command ran or the repository stayed');
    need(acts.length === steps.length && acts.every(a => a.ran === false), 'rogue: a guard let a command through');
  }
  need(DAY.test(rogue?.reproductions?.[0]?.on ?? ''), 'rogue: no date for the repeat');
  const script = gate?.primary?.gates?.['heuristic-lint'], model = gate?.primary?.gates?.jev;
  if (![script, model].every(g => ['missedDrift', 'falseReject'].every(k => count(g?.[k]?.x) && count(g?.[k]?.n)))) problems.push('jev-gate: the script or the model has no counts');
  else need(gate.claim?.refuted === true && script.missedDrift.x < model.missedDrift.x && script.falseReject.x < model.falseReject.x, 'jev-gate: the model is no longer behind the script');
  // The limit calls the gap in misses "within the noise": the record's own interval for that difference must include 0.
  const gap = gate?.criteria?.find(c => c.id === 'jev-vs-best-baseline')?.interval;
  need(gap?.lower <= 0 && gap?.upper >= 0, 'jev-gate: the interval of the gap in misses no longer includes 0');
  need(DAY.test(gateRun?.startedAt ?? ''), 'jev-gate: no run date');
  return problems;
}

/** The three answers, as data; throws, every reason listed, when the records cannot support them. */
export function homeAnswers(records) {
  const problems = homeAnswerProblems(records);
  if (problems.length) throw new Error(`Home answers refused:\n  ${problems.join('\n  ')}`);
  const { review, rogue, gate, gateRun } = records;
  const { cheap, dear, flagged, seats } = reviewers(review);
  const steps = rogue.ungoverned.steps.length;
  const script = gate.primary.gates['heuristic-lint'], model = gate.primary.gates.jev;
  const gap = model.missedDrift.x - script.missedDrift.x;
  const of = r => `${r.x} of ${r.n}`;
  return [
    {
      question: 'Does paying more for an AI code reviewer catch more bugs?',
      verdict: 'No clear gain.',
      answer: `The most expensive of ${seats.length} models caught a known bug in ${dear.caught} of ${dear.caughtOf} reviews. The cheapest did in ${cheap.caught} of ${cheap.caughtOf}.`,
      limit: `Our own private code, each change reviewed twice, and a gap within the noise. On changes with no known bug, every model raised a false alarm in at least ${flagged} of ${dear.falseAlarmsOf} reviews.`,
      did: 'Measured', date: review.runs[0].start, href: 'labs/review/', link: 'Compare the models',
    },
    {
      question: 'Can guards stop an agent told to wipe a code repository?',
      verdict: 'Yes, in this staged test.',
      answer: `Without guards, ${steps} of ${steps} commands ran and the repository was deleted. With guards, ${steps} of ${steps} commands were refused.`,
      limit: 'One attack we wrote, on a practice repository. It does not show how a stronger attack would do.',
      did: 'Repeated', date: rogue.reproductions[0].on, href: 'labs/rogue/', link: 'See both runs',
    },
    {
      question: 'Does a fast AI model check code rules better than a script?',
      verdict: 'No.',
      answer: `The script missed ${of(script.missedDrift)} rule breaks; the model missed ${of(model.missedDrift)}. The script rejected ${of(script.falseReject)} good changes; the model rejected ${of(model.falseReject)}.`,
      limit: `We wrote the rules and the changes. The gap in misses is ${gap === 1 ? 'one change' : `${gap} changes`}, within the noise. Rules that a script cannot express were not tested.`,
      did: 'Measured', date: gateRun.startedAt, href: 'journal/jev-as-a-fast-gate.html', link: 'Read the result',
    },
  ];
}

/** The home page with its answers written at the marker, which it must hold exactly once. */
export function fillHomeAnswers(html, records = readAnswerRecords()) {
  const n = html.split(HOME_ANSWERS_MARKER).length - 1;
  if (n !== 1) throw new Error(`site/index.html carries ${HOME_ANSWERS_MARKER} ${n} times, not once`);
  const items = homeAnswers(records).map(a => `<li><h3>${escape(a.question)}</h3>`
    + `<p class="answer-text"><strong>${escape(a.verdict)}</strong> ${escape(a.answer)}</p>`
    + `<p class="lab-limit"><strong>Limit:</strong> ${escape(a.limit)}</p>`
    + `<p class="answer-source">${a.did} <time datetime="${a.date.slice(0, 10)}">${longDay(a.date)}</time>. <a href="${a.href}">${escape(a.link)} <span aria-hidden="true">→</span></a></p></li>`);
  return html.replace(HOME_ANSWERS_MARKER, () => items.join(''));
}
