// scripts/rnd-factory-health.mjs — the 24/7 R&D factory's own dashboard.
//
// CRITIC finding (rndf-1128): "the factory already has about 10 crons spread over two repos ... There is no single
// place where a failure such as lab-waiting shows up, and open records PRs pile up unnoticed." This is a read-only
// report of (a) each factory workflow's last few runs and (b) every open odin-rnd PR from this factory's own
// automation, oldest first: head ref "records/*" (the lab runner's record-class PRs, landed automatically by
// .github/workflows/rnd-record-lander.yml on odin-labs, which selects only that one prefix) alongside head ref
// "data/broker-probe-*" (the weekly probe's data PRs, which land by human review, not the lander -- a stuck records/*
// PR is a lander problem; a stuck data/broker-probe-* PR is a review backlog, not the same kind of stuck). So a
// stuck pipeline or a pile of unreviewed data shows up in one place instead of needing a person to go look. It never
// opens, comments on, labels, closes or merges anything.
//
//   node scripts/rnd-factory-health.mjs [--json] [--runs N]
//       GH_TOKEN must be able to read Actions runs on odin-labs-ai/odin-labs (private) and odin-labs-ai/odin-rnd,
//       and list odin-rnd's pull requests. .github/workflows/rnd-weekly.yml mints the read-only App token this
//       needs. GITHUB_TOKEN is deliberately not accepted as a fallback here: a same-repo GITHUB_TOKEN cannot read
//       the private repo's runs regardless, so accepting it would only trade a clear "no token" refusal now for a
//       confusing API error later, once a read against odin-labs actually fails.
//
// Runs wherever it is given a token with that read access; the only place that exists today is the hosted
// rnd-weekly.yml run (never an operator laptop, rule 02 §16).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.github.com';

// Every workflow file this factory's own scheduled automation runs today (not a cron inside it -- one row per
// workflow file). Widening this list is how a new cron joins the dashboard; narrowing it needs a reason.
export const WORKFLOWS = [
  { repo: 'odin-labs-ai/odin-labs', file: 'lab-runner.yml' },
  { repo: 'odin-labs-ai/odin-labs', file: 'lab-runner-legs.yml' },
  { repo: 'odin-labs-ai/odin-labs', file: 'rnd-record-lander.yml' },
  { repo: 'odin-labs-ai/odin-labs', file: 'lab-waiting.yml' },
  { repo: 'odin-labs-ai/odin-labs', file: 'rnd-telemetry-truth-capture.yml' },
  { repo: 'odin-labs-ai/odin-rnd', file: 'broker-probe.yml' },
  { repo: 'odin-labs-ai/odin-rnd', file: 'rnd-weekly.yml' },
];

async function get(path, token) {
  const response = await fetch(`${API}${path}`, { headers: { authorization: `bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'odin-rnd-factory-health' } });
  if (response.status !== 200) {
    const body = await response.json().catch(() => ({}));
    throw new Error(`${path}: GitHub answered ${response.status}${body.message ? ` (${body.message})` : ''}`);
  }
  // A 200 whose body is not valid JSON is a real read failure, not an empty result: let the parse error propagate
  // so the caller's own error-reporting path (health()'s try/catch) reports it. Swallowing it into {} here would
  // turn a broken page into json.workflow_runs ?? [] (zero runs) or a non-array that silently ends pagination
  // early -- a partial PR count shown exactly like a complete one, with no error anywhere.
  return response.json();
}

// A cron health grid should count the cron's own runs: "schedule" (the cron firing) and "workflow_run" (a chained
// invocation, including one that legitimately skips a leg by design -- lab-runner-legs.yml's own pull_request-fetch
// skip is this shape). It should NOT count a "pull_request" or "push" run on a feature branch, which this workflow
// file may also run for reasons that have nothing to do with the cron's health.
const CRON_EVENTS = ['schedule', 'workflow_run'];

/** The last `n` cron-relevant runs of one workflow file (event schedule or workflow_run only), oldest to newest:
 * [{conclusion, status, htmlUrl, createdAt}]. */
export async function workflowRuns({ repo, file }, token, n = 7) {
  const perEvent = await Promise.all(CRON_EVENTS.map(event => {
    const path = `/repos/${repo}/actions/workflows/${encodeURIComponent(file)}/runs?event=${event}&per_page=${n}`;
    return get(path, token).then(json => {
      // A 200 of valid JSON but the wrong shape (no workflow_runs array at all) is a real read failure too, same
      // class as the undecodable-body case get() already lets propagate -- `json.workflow_runs ?? []` would have
      // silently read it as "zero runs this period", indistinguishable from an actually-healthy cron with nothing
      // scheduled yet.
      if (!Array.isArray(json.workflow_runs)) throw new Error(`${path}: response has no workflow_runs array`);
      return json.workflow_runs;
    });
  }));
  return perEvent.flat()
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .slice(-n)
    .map(r => ({ conclusion: r.conclusion, status: r.status, htmlUrl: r.html_url, createdAt: r.created_at }));
}

/** Every open odin-rnd PR from this factory's own automation, oldest first: head ref starts with "records/" (the
 * lab runner's record-class PRs, landed automatically -- .github/workflows/rnd-record-lander.yml on odin-labs
 * selects only this one prefix, "every open records/ PR") or "data/broker-probe-" (the weekly probe's data PRs,
 * which land by human review, not the lander: the two groups wait on different things, so a reader should not
 * read either one as "stuck in the lander"). [{number, title, headRefName, createdAt, htmlUrl}]. */
export async function openRecordsPRs(token) {
  const out = [];
  for (let page = 1; ; page++) {
    const path = `/repos/odin-labs-ai/odin-rnd/pulls?state=open&per_page=100&page=${page}`;
    const json = await get(path, token);
    // A 200 of valid JSON but the wrong shape (not an array at all) is a real read failure, never the same as
    // "this page came back empty" -- the two were conflated before, so a shape anomaly silently ended pagination
    // early instead of raising, reporting a partial PR count exactly like a complete one.
    if (!Array.isArray(json)) throw new Error(`${path}: response is not an array`);
    if (!json.length) break;
    for (const pr of json) {
      const ref = pr.head?.ref ?? '';
      // A fork PR's head branch lives in the fork, not this repo, but GitHub's API still reports whatever ref name
      // the fork author chose -- a fork can name its branch records/anything or data/broker-probe-anything on
      // purpose or by coincidence. Only a head whose own repo is this one is this factory's own automation.
      const sameRepo = pr.head?.repo?.full_name === 'odin-labs-ai/odin-rnd';
      if (sameRepo && (/^records\//.test(ref) || /^data\/broker-probe-/.test(ref))) {
        out.push({ number: pr.number, title: pr.title, headRefName: ref, createdAt: pr.created_at, htmlUrl: pr.html_url });
      }
    }
    if (json.length < 100) break;
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** The full report (odin-rnd-factory-health v1). A workflow or the PR listing that cannot be read is reported with
 * its own error, never silently dropped or mistaken for "nothing to report". */
export async function health(token, { runs = 7 } = {}) {
  const workflows = [];
  for (const w of WORKFLOWS) {
    try { workflows.push({ ...w, runs: await workflowRuns(w, token, runs) }); }
    catch (error) { workflows.push({ ...w, runs: [], error: error.message }); }
  }
  const report = { format: 'odin-rnd-factory-health', version: 1, asOf: new Date().toISOString(), workflows };
  try { report.openRecordsPRs = await openRecordsPRs(token); }
  catch (error) { report.openRecordsPRs = []; report.openRecordsPRsError = error.message; }
  return report;
}

// A skip (a leg that by design does nothing this run, e.g. lab-runner-legs.yml's own pull_request-fetch skip) is
// unambiguously benign: drawing it red would make a healthy, by-design skip look exactly like a real outage.
// 'neutral' (a GitHub Actions conclusion for some composite/manual outcomes) gets the same treatment. 'cancelled'
// does NOT: GitHub Actions reports the same conclusion, 'cancelled', both for a run someone deliberately stopped
// (benign) and for a run GitHub killed for exceeding its own timeout-minutes (a real hang worth a human's
// attention) -- the REST API gives no field that tells the two apart. Drawing it the same white as an
// unambiguous skip would hide a real class of failure; it gets its own, more cautious glyph instead.
const BENIGN_NON_SUCCESS = new Set(['skipped', 'neutral']);
const CAUTION_NON_SUCCESS = new Set(['cancelled']);
const emoji = r => (r.status !== 'completed' ? '⏳'
  : r.conclusion === 'success' ? '🟢'
  : BENIGN_NON_SUCCESS.has(r.conclusion) ? '⚪'
  : CAUTION_NON_SUCCESS.has(r.conclusion) ? '🟡'
  : '🔴');

// A cron that silently stopped firing still shows its last 7 (all-green) runs forever, with nothing to say they
// are old: the newest run's own age is shown per row (ageLabel, used by renderLines below) so a stopped cron
// reads as stale, not healthy.
/** How long ago `createdAt` was, measured from `asOf` (both ISO timestamps already on the report -- this never
 * reads the wall clock itself, so renderLines stays a pure function of its input). null if either is unreadable. */
export function ageLabel(asOf, createdAt) {
  const hours = (Date.parse(asOf) - Date.parse(createdAt)) / 3600000;
  if (!Number.isFinite(hours)) return null;
  return hours < 24 ? `${Math.round(hours * 10) / 10}h ago` : `${Math.round((hours / 24) * 10) / 10}d ago`;
}

const MAX_PRS_SHOWN = 10;

// `headRefName` comes from an open PR's branch name, and on this PUBLIC repo that is attacker-controlled (anyone can
// open a PR, including from a fork, with a head ref matching records/* or data/broker-probe-*). A git ref may legally
// contain Unicode line-separator look-alikes that are not ASCII control characters, so `git check-ref-format` never
// refuses them -- and Mattermost's own parser turns those into real newlines before it looks for a closing fence,
// which a crafted branch name could use to break out of renderLines()'s fenced block (rnd-weekly.mjs's inert()
// exists for exactly this class of bug, "refute pr39 final-8 #1"). Listed by numeric code point, never as a literal
// escape or glyph in source, to leave no room for one of them to end up copied into this file by mistake: 0x2424
// SYMBOL FOR NEWLINE, 0x2028 LINE SEPARATOR, 0x2029 PARAGRAPH SEPARATOR, 0x0085 NEXT LINE (NEL). This mirrors
// inert()'s normalisation without its inline-code-span wrapping (unnecessary inside an existing fence): strip every
// line-like character to a space and any backtick to a quote, so neither a fence-breaking backtick run nor a
// disguised newline can survive into the rendered line.
const LINE_LIKE_CODE_POINTS = new Set([0x2424, 0x2028, 0x2029, 0x0085]);
const isLineLike = ch => LINE_LIKE_CODE_POINTS.has(ch.codePointAt(0)) || /\s|\p{Cc}|\p{Cf}/u.test(ch);
const plain = text => Array.from(String(text), ch => (isLineLike(ch) ? ' ' : ch)).join('').replaceAll('`', "'").trim();

/** A human-readable line per workflow (the grid, with the newest run's own age) plus the open-PR count (capped,
 * never silently truncated), for the CLI and the weekly post alike. */
export function renderLines(report) {
  const lines = report.workflows.map(w => {
    const newest = w.runs.length ? w.runs[w.runs.length - 1] : null;
    const age = newest ? ageLabel(report.asOf, newest.createdAt) : null;
    return `${w.repo}/${w.file}: ${w.runs.length ? w.runs.map(emoji).join('') : '(no runs)'}${age ? ` (newest ${age})` : ''}${w.error ? ` ERROR: ${plain(w.error)}` : ''}`;
  });
  if (report.openRecordsPRsError) {
    lines.push(`open records/data PRs: ERROR: ${plain(report.openRecordsPRsError)}`);
  } else {
    const prs = report.openRecordsPRs;
    const shown = prs.slice(0, MAX_PRS_SHOWN).map(pr => `#${pr.number} (${plain(pr.headRefName)})`).join(', ');
    const left = prs.length - Math.min(prs.length, MAX_PRS_SHOWN);
    lines.push(`${prs.length} open records/data PR(s)${prs.length ? ': ' + shown : ''}${left ? `, +${left} more` : ''}`);
  }
  return lines;
}

export async function main(argv) {
  const token = process.env.GH_TOKEN;
  if (!token) { console.error('rnd-factory-health: GH_TOKEN is not set'); return 1; }
  const runsArg = argv.indexOf('--runs');
  const runs = runsArg !== -1 ? Number(argv[runsArg + 1]) : 7;
  if (!Number.isInteger(runs) || runs < 1) { console.error('rnd-factory-health: --runs wants a positive integer'); return 2; }
  const report = await health(token, { runs });
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(report)}\n`);
  else for (const line of renderLines(report)) console.log(line);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}
