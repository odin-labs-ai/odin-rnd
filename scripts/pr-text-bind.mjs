// Binds a PR text screen run (pr-text.yml, on workflow_run) to the one pull request and head it is named for, before
// any text is read. Everything it trusts is GitHub's own data: the workflow_run event names the triggering run's head
// and the pull requests GitHub matched to it; the pulls API returns that pull request now; and the compare API, asked
// by two commit shas (immutable), returns the commits the pull request's head adds to its base in one response.
// scripts/pr-text-bind.sh runs it with the two API calls.
//
//   node scripts/pr-text-bind.mjs number <workflow_run event.json>
//       prints the pull request's number
//   node scripts/pr-text-bind.mjs range <workflow_run event.json> <pull.json> <owner/repo>
//       prints <base sha>...<head sha>, the compare range, once the pull request is bound
//   node scripts/pr-text-bind.mjs event <workflow_run event.json> <pull.json> <compare.json> <owner/repo>
//       prints {"pull_request": <pull>} for scripts/pr-text-screen.mjs
//   node scripts/pr-text-bind.mjs commits <workflow_run event.json> <pull.json> <compare.json> <owner/repo>
//       prints the compare's commit list, for scripts/pr-text-screen.mjs --commits
//
// FAIL CLOSED, exit 1 with a fixed message: the triggering run was not a pull_request run; GitHub matched no pull
// request to it, or more than one; the pull request is closed, is not against this repository, comes from another
// repository (a fork's pull request is never screened, so never landed), or has moved to a head other than the one the
// run is named for (that head's own request runs the screen for it); or the compare is not of its base and that head,
// is not ahead of the base, is cut short (250 commits or more, or fewer listed than counted), does not end at that head,
// or counts other than the pull request's commits. No text of the pull request is ever printed in a message.
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;
// The compare API lists at most 250 commits in one response; a range that reaches it may be cut short.
const COMPARE_CAP = 250;

/** -> the pull request number the workflow_run event names; throws unless exactly one, at the run's head. */
export function boundNumber(event) {
  const run = event?.workflow_run;
  if (!run || run.event !== 'pull_request') throw new Error('pr-text bind: the triggering run is not a pull_request run');
  if (!SHA.test(run.head_sha ?? '')) throw new Error('pr-text bind: the triggering run has no head sha');
  const prs = run.pull_requests;
  if (!Array.isArray(prs) || prs.length !== 1) throw new Error(`pr-text bind: the triggering run matches ${Array.isArray(prs) ? prs.length : 'no'} pull requests, not exactly one`);
  const n = prs[0]?.number;
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('pr-text bind: the matched pull request has no number');
  if (prs[0]?.head?.sha !== run.head_sha) throw new Error('pr-text bind: the matched pull request is not at the run\'s head');
  return n;
}

/** -> {base, head}; throws unless the pull request read now is that one, open, of this repository, at that head. */
export function boundRange(event, pull, repo) {
  const n = boundNumber(event), head = event.workflow_run.head_sha;
  if (!pull || pull.number !== n) throw new Error('pr-text bind: the pulls API returned another pull request');
  if (pull.state !== 'open') throw new Error('pr-text bind: the pull request is not open');
  if (typeof repo !== 'string' || pull.base?.repo?.full_name !== repo) throw new Error('pr-text bind: the pull request is not against this repository');
  if (pull.head?.repo?.full_name !== repo) throw new Error('pr-text bind: the pull request comes from another repository');
  if (pull.head?.sha !== head) throw new Error('pr-text bind: the pull request has moved to another head; that head\'s request screens it');
  if (!SHA.test(pull.base?.sha ?? '')) throw new Error('pr-text bind: the pull request has no base sha');
  return { base: pull.base.sha, head };
}

/** -> {event: {pull_request}, commits} for pr-text-screen.mjs; throws unless the compare is exactly that pull request's commits. */
export function boundEvent(event, pull, compare, repo) {
  const { base, head } = boundRange(event, pull, repo);
  // Only a compare response (one immutable base...head read) is a commit list: a list read by pull request number,
  // over several pages, can mix revisions.
  if (!compare || typeof compare !== 'object' || Array.isArray(compare) || !Array.isArray(compare.commits)) throw new Error('pr-text bind: the commit list is not a compare of the base and the head');
  if (compare.base_commit?.sha !== base) throw new Error('pr-text bind: the compare is not from the pull request\'s base');
  if (compare.status !== 'ahead' && compare.status !== 'diverged') throw new Error('pr-text bind: the head is not ahead of the base');
  const total = compare.total_commits, commits = compare.commits;
  if (!Number.isSafeInteger(total) || total < 1 || total >= COMPARE_CAP || commits.length !== total) throw new Error('pr-text bind: the compare\'s commit list is cut short or empty');
  if (commits.at(-1)?.sha !== head) throw new Error('pr-text bind: the commit list does not end at the head');
  if (total !== pull.commits) throw new Error('pr-text bind: the compare does not count the pull request\'s commits');
  return { event: { pull_request: pull }, commits };
}

function main([mode, eventPath, pullPath, thirdPath, fourth]) {
  // A parse error quotes the input, which could be the pull request's text: it is reported by a fixed message instead.
  const read = p => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { throw new Error('pr-text bind: an input is missing or not JSON'); } };
  if (mode === 'number' && eventPath) return console.log(String(boundNumber(read(eventPath))));
  if (mode === 'range' && eventPath && pullPath && thirdPath) {
    const { base, head } = boundRange(read(eventPath), read(pullPath), thirdPath);
    return console.log(`${base}...${head}`);
  }
  if ((mode === 'event' || mode === 'commits') && eventPath && pullPath && thirdPath && fourth) {
    const bound = boundEvent(read(eventPath), read(pullPath), read(thirdPath), fourth);
    return console.log(JSON.stringify(mode === 'event' ? bound.event : bound.commits));
  }
  throw new Error('pr-text bind: usage: number <event> | range <event> <pull> <owner/repo> | event|commits <event> <pull> <compare> <owner/repo>');
}

const invoked = () => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } };
if (process.argv[1] && invoked()) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
