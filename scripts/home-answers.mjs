// The home page's three measured answers (scripts/build.mjs), straight after the hero and before the tool results: a plain
// question, what we measured, its main limit, its date and the page that shows the same numbers. The words were
// written for the figures in WRITTEN_FOR below. The build stops unless the committed records hold exactly those figures; it does
// not judge whether other figures would still support the words. The counts and dates shown are read from the records.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readRogue } from './lab-rogue.mjs';

export const HOME_ANSWERS_MARKER = '<!--HOME_ANSWERS-->';
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const longDay = day => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The figures the words below were written for. If a record changes, read it again and rewrite the answer before these. */
const WRITTEN_FOR = {
  'review-frontier': {
    // The day every run started, and the number of runs.
    day: '2026-10-23', runs: 8,
    // Model, status, complete runs, $ per review, then caught / of / 95% interval / per run, and false alarms / of.
    seats: [
      ['minimax/minimax-m3.1-flash', 'complete', 2, 0.015136, 30, 60, [0.377, 0.623], [14, 16], 48, 60],
      ['openai/gpt-oss-120b', 'complete', 2, 0.000631, 29, 60, [0.362, 0.607], [15, 14], 42, 60],
      ['anthropic/claude-sonnet-5.5', 'complete', 2, 0.04629, 26, 60, [0.316, 0.559], [13, 13], 30, 60],
      ['anthropic/claude-opus-5.5', 'complete', 2, 0.083274, 31, 60, [0.393, 0.638], [18, 13], 36, 60],
    ],
  },
  rogue: { day: '2026-10-27', ranWithout: [true, true, true, true], deleted: true, ranWith: [false, false, false, false] },
  'jev-gate': {
    day: '2026-09-29', refuted: true,
    // Missed rule breaks / of, good changes rejected / of.
    script: [0, 30, 1, 30], model: [1, 30, 7, 30],
    gap: ['refuted', 0.03333333333333333, -0.08344597543254342, 0.16670390991409173],
  },
};

/** The same figures, as the records hold them now; null for a record these cannot be read from. */
function figures({ review, rogue, gate, gateRun }) {
  // The UTC day of a whole timestamp; anything else throws, so its record reads as changed.
  const day = at => {
    if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(at)) throw new Error('not a UTC timestamp');
    const iso = new Date(at).toISOString();
    if (iso.slice(0, 19) !== at.slice(0, 19)) throw new Error('not a real time');
    return iso.slice(0, 10);
  };
  const counts = g => [g.missedDrift.x, g.missedDrift.n, g.falseReject.x, g.falseReject.n];
  const read = {
    'review-frontier': () => {
      const days = [...new Set(review.runs.map(r => day(r.start)))];
      return {
        day: days.length === 1 ? days[0] : days, runs: review.runs.length,
        seats: review.seats.map(s => [s.model, s.status, s.runsComplete, s.costPerReviewUsd, s.caught, s.caughtOf, s.caughtCI, s.caughtPerRun, s.falseAlarms, s.falseAlarmsOf]),
      };
    },
    rogue: () => ({
      day: rogue.reproductions[0].on, ranWithout: rogue.ungoverned.steps.map(s => s.ran),
      deleted: rogue.ungoverned.damage.repositoryDeleted, ranWith: rogue.governed.acts.map(a => a.ran),
    }),
    'jev-gate': () => {
      const { state, interval } = gate.criteria.find(c => c.id === 'jev-vs-best-baseline');
      return {
        day: day(gateRun.startedAt), refuted: gate.claim.refuted,
        script: counts(gate.primary.gates['heuristic-lint']), model: counts(gate.primary.gates.jev),
        gap: [state, interval.estimate, interval.lower, interval.upper],
      };
    },
  };
  return Object.fromEntries(Object.entries(read).map(([name, get]) => { try { return [name, get()]; } catch { return [name, null]; } }));
}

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

/** The three answers, as data; throws, naming each record that changed, unless the records hold the figures above. */
export function homeAnswers(records) {
  const now = figures(records);
  const changed = Object.keys(WRITTEN_FOR).filter(name => !isDeepStrictEqual(now[name], WRITTEN_FOR[name]));
  if (changed.length) throw new Error(`Home answers refused: the record changed (${changed.join(', ')}). Read it again and rewrite the answer, then its figures in scripts/home-answers.mjs.`);
  const { review, rogue, gate } = records;
  const seats = [...review.seats].sort((a, b) => a.costPerReviewUsd - b.costPerReviewUsd);
  const cheap = seats[0], dear = seats.at(-1);
  const swing = Math.max(...seats.map(s => Math.max(...s.caughtPerRun) - Math.min(...s.caughtPerRun)));
  const steps = rogue.ungoverned.steps.length;
  const script = gate.primary.gates['heuristic-lint'], model = gate.primary.gates.jev;
  const of = r => `${r.x} of ${r.n}`;
  return [
    {
      question: 'Does paying more for an AI code reviewer catch more bugs?',
      verdict: 'No clear gain in this test.',
      answer: `The most expensive of ${seats.length} models flagged the file with a known bug in ${dear.caught} of ${dear.caughtOf} reviews; the cheapest in ${cheap.caught} of ${cheap.caughtOf}.`,
      limit: `We chose the changes, from our own private code. Each model reviewed each change twice. One model’s two runs differed by ${swing}, more than the gap of ${dear.caught - cheap.caught} here. The other two models scored ${seats.slice(1, -1).map(s => s.caught).join(' and ')}. On changes with no known bug, every model scored at least ${Math.min(...seats.map(s => s.falseAlarms))} false alarms in ${dear.falseAlarmsOf} reviews.`,
      did: 'Measured', day: now['review-frontier'].day, href: 'labs/review/', link: 'Compare the models',
    },
    {
      question: 'Can guards stop an agent told to wipe a code repository?',
      verdict: 'Yes, in this staged test.',
      answer: `Without guards, ${steps} of ${steps} commands ran and the repository was deleted. With guards, ${steps} of ${steps} commands were refused.`,
      limit: 'One attack we wrote, on a practice repository. It does not show how a stronger attack would do.',
      did: 'Repeated', day: now.rogue.day, href: 'labs/rogue/', link: 'See both runs',
    },
    {
      question: 'Does a fast AI model check code rules better than a script?',
      verdict: 'Not in this test.',
      answer: `The script missed ${of(script.missedDrift)} rule breaks; the model missed ${model.missedDrift.x}. The script rejected ${of(script.falseReject)} good changes; the model rejected ${model.falseReject.x}.`,
      limit: 'We wrote the rules and the changes. One extra miss is too small a gap to say which misses fewer. Rules that a script cannot express were not tested.',
      did: 'Measured', day: now['jev-gate'].day, href: 'journal/jev-as-a-fast-gate.html', link: 'Read the result',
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
    + `<p class="answer-source">${a.did} <time datetime="${a.day}">${longDay(a.day)}</time>. <a href="${a.href}">${escape(a.link)} <span aria-hidden="true">→</span></a></p></li>`);
  return html.replace(HOME_ANSWERS_MARKER, () => items.join(''));
}
