// Binds a PR text screen run (pr-text.yml, on workflow_run) to the one pull request and head it is named for, before
// any text is read. Everything it trusts is GitHub's own data: the workflow_run event names the triggering run's head
// and the pull requests GitHub matched to it; the pulls API returns that pull request now.
//
//   node scripts/pr-text-bind.mjs number <workflow_run event.json>
//       prints the pull request's number
//   node scripts/pr-text-bind.mjs event <workflow_run event.json> <pull.json> <commits.json> <owner/repo>
//       prints {"pull_request": <pull>} for scripts/pr-text-screen.mjs
//
// FAIL CLOSED, exit 1 with a fixed message: the triggering run was not a pull_request run; GitHub matched no pull
// request to it, or more than one (a fork's pull request is never matched, so it is never screened, and never landed);
// the pull request is closed, belongs to another repository, or has moved to a head other than the one the run is
// named for (that head's own request runs the screen for it); or its last commit is not that head. No text of the pull
// request is ever printed in a message.
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;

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

/** -> {pull_request} for pr-text-screen.mjs; throws unless the pull request read now is that one, open, at that head. */
export function boundEvent(event, pull, pages, repo) {
  const n = boundNumber(event), head = event.workflow_run.head_sha;
  if (!pull || pull.number !== n) throw new Error('pr-text bind: the pulls API returned another pull request');
  if (pull.state !== 'open') throw new Error('pr-text bind: the pull request is not open');
  if (typeof repo !== 'string' || pull.base?.repo?.full_name !== repo) throw new Error('pr-text bind: the pull request is not against this repository');
  if (pull.head?.sha !== head) throw new Error('pr-text bind: the pull request has moved to another head; that head\'s request screens it');
  const commits = Array.isArray(pages?.[0]) ? pages.flat() : pages;
  if (!Array.isArray(commits) || commits.length === 0 || commits.at(-1)?.sha !== head) throw new Error('pr-text bind: the commit list does not end at the head');
  return { pull_request: pull };
}

function main([mode, eventPath, pullPath, commitsPath, repo]) {
  // A parse error quotes the input, which could be the pull request's text: it is reported by a fixed message instead.
  const read = p => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { throw new Error('pr-text bind: an input is missing or not JSON'); } };
  if (mode === 'number' && eventPath) return console.log(String(boundNumber(read(eventPath))));
  if (mode === 'event' && eventPath && pullPath && commitsPath && repo) return console.log(JSON.stringify(boundEvent(read(eventPath), read(pullPath), read(commitsPath), repo)));
  throw new Error('pr-text bind: usage: number <event> | event <event> <pull> <commits> <owner/repo>');
}

const invoked = () => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } };
if (process.argv[1] && invoked()) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
