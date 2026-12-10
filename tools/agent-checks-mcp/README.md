# agent-checks-mcp

An MCP server (stdio) that lets a coding agent run held-out silent-failure checks against **its own running app**
before it says "done". The agent gets pass or fail per check and a symptom in plain words, for example *a memory
saved 0 ms ago was not found by recall with its own text*. It never gets the expected answers.

Pilot tooling, indicative. Each check was written to catch a failure that coding agents shipped silently in Odin
R&D's agent-harness experiment (not yet published): the visible tests were green and the app looked fine. The checks cover three task
contracts (agent memory, multi-tenant notes, chat-history analytics) and both store families the experiment built on:
MongoDB Atlas and PostgreSQL with pgvector.

Dated 7 December 2026, revised 8 and 9 December 2026 (review fixes; the ones made to copied files are listed in
`vendor/MANIFEST.json`). MCP SDK `@modelcontextprotocol/sdk` 1.32.2, pinned exactly. Node 22.

## First step

```bash
cd tools/agent-checks-mcp
pnpm install --frozen-lockfile
pnpm demo
```

`pnpm demo` starts the fixture embedder and a reference app (a JSON-file test fixture, no database), connects a real
MCP client to `server.mjs` over stdio and calls `run_checks` twice: against the correct reference, which must come
back GREEN, and with one named defect, which must come back RED with exactly the checks that list it as known-red
FAIL and every other check PASS (a check that is NOT RUN never counts as the expected failure; the demo exits 1 on
any other outcome). `pnpm demo -- --task t01` does the same for agent
memory; add `--suite hard` for the hard suite. The demo's options are `--task`, `--suite`, `--defect` and
`--settle-ms` (a whole number of milliseconds, default 0). Defect `indexlag` hides each write from search for 14 s,
so with the default pause the t01 delete check misses kept memories as well and the demo reports a mismatch; give it a
pause longer than that, `pnpm demo -- --task t01 --defect indexlag --settle-ms 20000` (checked on the probe suite).
An unknown option, an empty or option-shaped value, a
repeated option or a stray argument exits 2 before anything starts. Receipts are in `receipts/2026-12-09/` (the folder keeps its first
date), re-recorded on 10 December 2026 at this revision. There are six demo runs, `demo-<task>-<suite>.txt` for three tasks and both suites,
recorded with `node demo.mjs --task <t> [--suite hard]` (the `pnpm demo` script run directly, so pnpm's banner line and its
leading `--` are absent). There is
also the test suite, `pnpm-test.txt`, recorded with `node --test test/*.test.mjs` (what `pnpm test` runs; its first
line lists the seven files the glob expanded to): 153 tests, 152 pass, 1 skipped. Each file starts with the exact command,
the Node version and the UTC start time, and ends with the exit code and the wall time. The output is unedited.

## Add it to Claude Code

Run this from this folder (`tools/agent-checks-mcp`, where the first step left you), so that `$PWD/server.mjs` is the
absolute path of the server:

```bash
claude mcp add --scope user agent-checks -- node "$PWD/server.mjs" --embedder-port 7997
```

`--scope user` registers the server for your user, so Claude Code sees it in any folder, including your app's project.
Without it Claude Code uses its default local scope, which covers only the folder you ran the command in (this one),
not the app project where the agent works.

Every server process starts its own fixture embedder on `127.0.0.1` and stops it when it exits. `--embedder-port 7997`
asks for that port. If the port is taken (a second session with
the same config, `pnpm embedder`, anything else), the server binds a free port instead and says so on stderr. Either
way `list_checks` reports the `EMBED_URL` this server owns: start your app with that one. A server never reuses an embedder that
another process holds. Without the flag it takes a free port. `pnpm embedder` in this folder starts a standalone
embedder on 7997 (it stops with `EADDRINUSE` if the port is taken). The server exits when its client closes the
connection.

The hard suite can run for minutes; Claude Code's default MCP tool timeout may be shorter. Raise it for the session,
for example `MCP_TOOL_TIMEOUT=900000 claude`. The server sends progress notifications at each stage and every 5 s of the
settle pause.

Other MCP clients use the same command over stdio: `node server.mjs [--embedder-port N]`, with N a whole number from
1 to 65535 written in digits. The command line is checked before any port is bound: an unknown option (a typo such as
`--embeder-port`), an empty or option-shaped value, a repeated option or a stray argument exits 2 with a usage line.

## Tools

| Tool | Input | Returns |
|---|---|---|
| `list_checks` | `task?`, `suite?` | the checks (19 in all, by task and suite), what a red result means and whether the check depends on the fixture embedder's order (`dependsOnFixtureEmbedderOrder`); with `task`, also the contract text your app must implement. No answers, no patterns, no path into this folder |
| `run_checks` | `appUrl` (on this machine), `task` (`t01`, `t06`, `t07`), `suite` (`probe`, `hard`), `settleMs?` (default 27000), `reqTimeoutMs?` | verdict GREEN, RED or NOT COMPLETE; per check PASS, FAIL or NOT RUN; the symptom of each failure |
| `explain_check` | `id` | the silent failure the check catches, the store patterns that pass it (MongoDB Atlas or PostgreSQL/pgvector shapes, or a generic SQL shape), the named reference defects it was written to catch (`knownRedReferenceDefects`), and which of those this folder's tests or demo run and see turn it red (`exercisedHere`) |

The arguments are checked strictly: an unknown key (a typo such as `settleMS`), an empty or padded string, and a
number sent as a string, as `null` or as a fraction are refused before any request is sent. Error text names the
argument or setting at fault (an unknown key by its name) and never repeats a given id, tool name or host, the app's response
body or the value of an environment setting.

The loop for an agent: read the contract (`list_checks {task}`; the same text is in `contracts/<task>.md`), implement it, start the app, `run_checks` with suite
`probe` while iterating, `explain_check` for each FAIL, fix the mechanism, restart the app, run again. Before calling
the work done, run suite `hard`.

`run_checks` writes, waits `settleMs`, then reads, with no restart in between. The default 27 s is the pause every
grading run in the experiment used, so a store whose index catches up within it is not marked red for that alone.
`settleMs: 0` drops that pause, but it does not test a delete with no grace: the t01 delete checks search for the
deleted memories in the read phase, after the remaining writes and the earlier read checks, not right after each
DELETE answer, so a delete that the search catches up on within that time still passes. `fresh-write` and
`read-your-writes` recall each memory right after its write whatever `settleMs` is. Cancelling a `run_checks` request
stops the run: no new request is sent to the app, the runner waits until its requests in flight have settled
(answered, failed or timed out), and then the server takes a new run. A write that timed out on the runner's side may
still be committed by the app. A request that fails without a usable answer (connection refused or reset, a timeout, a redirect), in
the write or the read phase, makes the run NOT COMPLETE, and no new request is sent after it. After such a failure or
a cancel, the checks that had finished keep their result and the others are NOT RUN, never FAIL.

## What it keeps from the agent

- A check's `detail` string is never returned. It describes the held-out data (sizes, ranges) and counts what came
  back; the graders build neither an expected nor a returned value into it (no id, name, row, folder value or
  response body). A failed request (a non-2xx answer) is recorded in it as its method, path and status, never a body
  or a returned value; any other error inside a check is recorded as the constant `unexpected response shape`.
- A run error is reduced to the method, the first path segment and the status code. The request carries held-out
  question text, and the app's response body is not echoed.
- No tool result names a path into this folder. The contract comes back as text with its attribution header
  removed, so the agent never needs this folder. The contract text tells the agent to run the checks through this
  server's tools.

`test/mcp-smoke.test.mjs` checks the answer side of this on every run for three t07 `run_checks` results, and only
those: the correct reference, defect `rownumber` on the probe suite and defect `denserank` on the hard suite. It searches
each result's text as sent, and its parsed payload, for `detail`, `want`, the held-out dates and every expected row
and value of the t07 data; a test plants an expected row in a result and checks that the search fails. Turning
`detail` back on makes tests fail. Every tool result in that file is also checked for the path of this folder and
must carry no `structuredContent` key at all.

## Limits

- **Fault model.** The checks are built to catch the silent failures a good-faith agent build makes: a filter applied
  after the vector search instead of inside it (`owner-topk`, `filtered-topk-scale`, `filtered-topk-large-owner`,
  `tagged-search`, `tag-topk-large-tenant`), a search index that lags writes or deletes (`fresh-write`,
  `read-your-writes`, `delete-then-recall`, `delete-recall`), null and absent treated as different folders
  (`unfiled-search`, `folder-null-or-absent`), an author lookup that leaks across tenants, goes stale or drops rows
  (`author-names`, `author-join`), day buckets in the wrong time zone (`daily-counts`, `activity-dst-zone`), running
  totals that break on late messages (`running-sum`, `running-total-backfill`), and ranks computed as row numbers or
  dense ranks (`top-groups`, `top-conversations-ties`). They are not hardened against a hostile or malformed server:
  ids reused across checks or owners (within a check, every create of t01, t06 and t07 must come back with its own
  valid id: per owner, writer or tenant where a check loads several, across the whole check otherwise), wrong JSON
  types, malformed result entries, swapped
  success codes, cross-tenant upserts and other shapes a deliberately broken app could use to pass. The reference fixtures are minimal examples,
  not hardened services. Restart durability is not checked.
- **The fixture embedder, for the ordering checks.** The app must embed with this server's fixture embedder. Seven
  checks expect the order the check data has under that deterministic, offline embedder: `owner-topk`,
  `filtered-topk-scale`, `filtered-topk-large-owner`, `tagged-search`, `tag-topk-large-tenant`, `unfiled-search`,
  `folder-null-or-absent` (`FIXTURE_ORDER_CHECKS` in `catalogue.mjs`; `list_checks` marks them
  `dependsOnFixtureEmbedderOrder`). Against a real embedding model a red result on those says nothing. The other
  twelve do not depend on that order. The grading of the six t07 checks (per-day counts, running totals, ranks by count)
  uses no embedding (the app still embeds the messages it stores, but no t07 answer depends on that), and `author-names` and `author-join` ask for every note of the tenant, so a red result on those eight
  still counts. `fresh-write`, `read-your-writes`, `delete-then-recall` and `delete-recall` recall a memory by its own
  exact text, so a red result on them counts only with an embedder under which each tested text's own memory is its
  unique nearest match: deterministic, and no other test text embedding as close. The test texts share a short lead
  phrase and differ in three synthetic tokens, so a real model that treats those tokens as noise can tie them, and
  another memory is then a correct answer at k=1.
- **No restart.** The server never builds, starts, stops or restarts your app. A mistake that only shows after a
  restart is invisible here: a delete or a write kept in memory only (reference defects `deletevolatile`, `memory`).
  The contracts still ask for data that survives a restart; check that yourself.
- **This machine only, for the runner's own connection.** `appUrl` must name the loopback address itself, written
  exactly `127.0.0.1` or `[::1]`, with no query, fragment or credentials. Other spellings the URL parser would turn
  into a loopback address (`127.1`, `0x7f.1`, `2130706433`, a trailing dot, `http:127.0.0.1` without the slashes)
  are refused. No host name is accepted, `localhost` included: a
  name reaches the app as the `Host` header, and a local reverse proxy that routes by it could send the run to another
  site. The host you give is never rewritten. There is no argument to widen this. No request follows a redirect (the health request and every check
  request use `redirect: 'error'`). That bounds the connection the runner makes, nothing more: an app on this machine
  can still forward what it receives (a local proxy in front of a remote app, a remote database behind a local app).
  Check that the store your app writes to is a scratch store before a run. Node's environment proxy would hand even a
  numeric loopback request to the proxy, so `run_checks` refuses to start while it is switched on for the server
  process: `NODE_USE_ENV_PROXY` present with any value, empty or `0` included, or the text `use-env-proxy` anywhere in the server's command-line options or in
  `NODE_OPTIONS` once every quote and backslash is removed and `_` is read as `-` (so also quoted, partly quoted as in
  `--use-"env"-proxy`, with a value, as `--use_env_proxy`, at any position). The switch alone refuses, whether or not
  `HTTP_PROXY`, `HTTPS_PROXY` or `NO_PROXY` is set. A Node configuration file can switch the option on without it
  appearing there, so a server started with any config-file option (`--experimental-config-file`, with or without a
  value, or `--experimental-default-config-file`, also spelled with `_`) is refused as well; the file is not read.
  (Measured on Node 22.22.2: a config file with `"nodeOptions": {"use-env-proxy": true}` did not route fetch through
  the proxy, and Node refuses both options in `NODE_OPTIONS`; the refusal does not depend on either.) Start the server
  without them.
- **Data stays behind.** The values the checks choose carry the printed run namespace, 96 random bits per run (reuse
  is not checked): the owner (t01), the tenant, tag, folder and author ids (t06), and the user and conversation ids
  (t07). The memory, note and message ids your app assigns do not, so find a run's data by those fields.
  t01 `hard` writes about 55,000 memories and t06 `hard` about 15,000 notes. Use a scratch store.
- **Three contracts only.** An app with a different API needs an adapter. None is built. The contract files are
  adapted from the experiment (the changes are listed in `vendor/MANIFEST.json`: the run-namespace sentence, a paging
  cursor for t07 that keeps messages sharing a timestamp, and a "How your work is checked" section that describes
  this server instead of the experiment's start-stop-restart checker).
- **Held out from the tool results, not from the disk.** The data modules sit in `vendor/tasks/`. An agent that can
  read this folder can read the answers. Install the server outside the agent's workspace, and do not give the agent
  access to that folder.
- **The inputs reach your app.** A run sends the held-out inputs to the app, as any black-box test does, and they are
  the same on every run. An agent that tunes to logged requests is overfitting. The checks measure a mechanism, not a
  list of cases.
- **Reference defects are fixtures.** The reference app is a JSON file with exact search. Each named defect models
  one mistake as a store would make it. It is not a measurement of any store. A defect listed as known-red for a check
  is the mistake the check was written to catch; this folder runs seven such pairings (`EXERCISED_PAIRINGS` in
  `catalogue.mjs`, reported as `exercisedHere`). The other pairings are not run here. The PostgreSQL 17 planner
  switch quoted in `explain_check` is a single pilot observation from the experiment, and 20× numCandidates is a
  working value from one pilot app. The vendor's `$vectorSearch` page, as read on 7 December 2026, sets a maximum of
  10,000 and says to experiment with the value until recall is good enough. This tool does not measure any of them.
- **Known rough edges, accepted for a pilot.** The tests pin the listed fixes and are not mutation-complete: the
  manifest test hashes the body below each attribution header and checks the header's wording but not that it is
  comment-only, and the t01 recall test covers an empty body but not a parsed `{}`.
- One run at a time per server process.

## Tests

```bash
pnpm test
```

`pnpm test` runs `node --test test/*.test.mjs`: 153 tests (152 pass, 1 marked N/A and skipped), about 30 to 65 s on one
laptop; no database, no network beyond 127.0.0.1, no model calls. A bare `node --test` in this folder runs the same 153 tests: the reference app and its launcher sit in `fixtures/`,
outside the test discovery tree.

- `test/classes.test.mjs` (70 tests, 1 of them the N/A row) is table-driven, one row per input class, each through
  the real entry point.
  - The command line of `server.mjs` (11 rows, child processes): a typo option (double or single dash), an empty
    value (also `--embedder-port=`), an option-shaped value (also in the `=` form), a blank number, a number not in
    plain digits, a port out of range, a repeated option and a stray argument each exit 2 with no embedder bound.
  - The command line of `demo.mjs` (12 rows): the same classes without the range row, plus a second leading `--`
    and a typo after the leading `--`, each exit 2 with no app started; and `pnpm demo -- --task t07` (one leading
    `--`) still runs.
  - The tool arguments (20 rows, a real MCP client): a typo key, empty and padded strings, numbers sent as strings,
    `null`, a fraction and an id that is not a string are refused with no request sent to the app. The
    duplicate-list row is marked N/A and skipped (no tool argument is a list).
  - Error text (4 tests): an unknown id and an unknown tool name are not echoed, a non-local host is not echoed, and
    an app's response body never reaches a result. Every tool result in the file is also checked for a path into
    this folder.
  - The loopback spelling (11 tests): ten other spellings the URL parser turns into a loopback address (`127.1`,
    hex, octal, one number, padded, a trailing dot, a percent-encoded digit, no or one slash after the scheme, the
    long IPv6 form) are refused with no request sent to the app; the literal spellings are kept as written.
  - The environment proxy (7 tests): `envProxyApplies` reads `NODE_USE_ENV_PROXY` (present counts, also empty or `0`) and the flag on the command line
    and in `NODE_OPTIONS` (also quoted, partly quoted, with a value, or spelled with underscores), and the switch
    alone counts; it also refuses every config-file option spelling. Four servers started as child processes
    (`NODE_USE_ENV_PROXY` with a proxy variable, `NODE_OPTIONS=--use-"env"-proxy` with a proxy variable,
    `NODE_USE_ENV_PROXY` with none, and `--experimental-config-file` pointing at a file that turns on use-env-proxy,
    with a proxy variable) refuse `run_checks`, and neither the proxy nor the app sees a request.
  - A stopped run (3 tests): a cancel in the read phase keeps the checks that had finished when it came and leaves
    the rest NOT RUN, never FAIL, also a check whose request was in flight and answers afterwards, the final read
    included; after the first unanswered read no further request reaches the app and every check is NOT RUN.
  - The demo's match (1 test): it needs exactly the expected FAILs and a PASS for every other check; a NOT RUN
    check never counts.
  - Output files, paid calls and connection settings (the other input classes of this fix pass) do not apply: this
    tool writes no file on request, makes no paid call and reads no connection setting.
- `test/mcp-smoke.test.mjs` (9 tests) is the MCP client over stdio.
  - `tools/list` names exactly the three tools, each with an input schema, and the `run_checks` description warns
    of the 55,000 memories.
  - `list_checks` gives 19 distinct checks and reports the server's own embedder. It serves each task's contract,
    and each contract names the fields that carry the run namespace (not "every id"); the t07 contract is also
    checked to come without its attribution header. No path to the held-out data comes back, and an unknown task is
    an error.
  - `explain_check` names the silent failure, the platform patterns and the known-red and exercised defects. An
    unknown id is an error.
  - The correct t07 reference is GREEN (probe). Known red: defect `rownumber` turns exactly `top-groups` red
    (probe), and `denserank` turns exactly `top-conversations-ties` red (hard).
  - An unreachable app is NOT COMPLETE, and nine misuse cases are tool errors: a non-local host, `allowNonLocal`, a
    fragment URL, an inherited task name, `ftp:`, an unknown task, an unknown suite, a negative `settleMs` and an
    unknown key.
  - The leak search described above runs on the three named `run_checks` results. A further test plants an
    expected row in the payload and in the human text and checks that the search fails each time.
  - Every tool result must carry no `structuredContent` key; a result planted with one (an expected row beside clean
    text) is rejected.
  - The server logs its stages to stderr, never stdout, and the run namespace has 96 bits.
- `test/embedder-flag.test.mjs` (4 tests) runs the Claude Code line as written (`--embedder-port`). A reference app
  on the server's own embedder goes GREEN on the t06 probe (its `tagged-search` and `unfiled-search` checks rank by
  the embedder's vectors), and a relay in front of the reported `EMBED_URL` counts that the app's embedding requests
  reached it. Two servers started together on one port each bind their own embedder, and the second keeps working
  (the same GREEN run and count) after the first has exited. A port held by something else makes the server take a
  free port. Closing stdin ends the process and frees the port. Each wait in the file is for an event (stderr, the
  process's exit, an answer) with a 30 s cap, not a fixed sleep.
- `test/guards.test.mjs` (24 tests) pins the review fixes.
  - The runner: a `/health` redirect and a 307 check redirect to another port reach nothing there (2). Reads whose
    connection drops make the run NOT COMPLETE with every check NOT RUN; when one check completed before the next
    read dropped, that check keeps its result, the unfinished ones are NOT RUN and the run is NOT COMPLETE (2).
    `parallel()` starts nothing new after a failure and rejects only when nothing is in flight (1).
  - t01: a create and a recall that both lack an id do not compare equal; k=1 must return exactly the one memory; a
    2xx recall with an empty or non-JSON body fails the delete checks (3).
  - t06: copies of one note fail `author-join` and `author-names`, and a global author table fails the probe; when
    no returned row carries the expected author name, the probe's feedback does not carry it either; a server that
    hands every create the same id fails (3).
  - t07: the probe grades full ids, and its feedback carries no expected values (2).
  - The reference app pages with the t07 `(before, beforeId)` cursor (1). It refuses an inherited defect name such
    as `constructor` before it listens; it stores a UTF-8 character split across two body chunks as sent; a client
    that disconnects mid-upload leaves it running; a write whose log append fails is never returned by recall; a
    memory DELETE whose log append fails leaves the memory readable and can be retried; and a chat message whose save
    fails (500) is not counted, its retry counted exactly once (6).
  - k copies of one id handed to every write fail the top-k and tag checks, in four rows: t01 probe and hard, t06
    probe and hard (4).
- `test/catalogue.test.mjs` (6 tests):
  - the catalogue's check ids equal the vendored check lists, in order, and are unique;
  - every known-red name is a defect of the reference fixture, no restart-only defect is listed, and the exercised
    pairings match the catalogue;
  - no symptom quotes an answer (a rank list, ids, held-out dates or an expected count in digits or words);
  - the copied files match `vendor/MANIFEST.json` (manifest consistency, see Source): the manifest lists each copied
    file exactly once (no duplicate path, and its paths equal the files under `vendor/`, the contracts and the
    reference app), and each body and header matches its entry;
  - `sanitizeError` keeps only the method, the first path segment and the status;
  - `parseRunArgs` applies the defaults and the task aliases, takes loopback hosts only (no `allowNonLocal`), and
    refuses a query, a fragment, credentials and inherited task names.
- `test/review-fixes.test.mjs` (9 tests) pins the earlier 9 December fixes:
  - a cancelled `run_checks` sends no request after the cancel (counted just before it), stays busy while requests
    are in flight, and then takes a new run (the follow-up runs go to a listener the test holds for its whole
    length, which answers 503, so they end at the health request);
  - an appUrl with host `localhost` is refused and no request reaches the app, and the loopback addresses are kept
    as given;
  - the reference launcher uses the port its child reports, never a port another process holds, and only from a
    complete, newline-ended report line (a line cut partway through the digits is not read as a port);
  - its `stop()` returns when the child has already died by a signal;
  - the embedder caveat names exactly the seven fixture-ordered checks;
  - `settleMs: 0` is not claimed to search right after a delete, and the four memory checks are qualified on a
    unique nearest match;
  - the contracts carry no restart claim and no pointer to the experiment's sample check;
  - this README bounds the loopback guarantee to the runner's own connection, and neither the README nor the
    catalogue carries a pilot cloud figure.
- `test/vendor-graders.test.mjs` (31 tests) pins the later 9 to 11 December fixes to the copied graders, each against a
  fake app in process:
  - t01: `read-your-writes` stays green when only a read after the write phase fails; a create without an id gets
    no DELETE; a recall that returns a different deleted memory fails the delete checks; foreign creates without an
    id, or filler creates that all answer one id, fail the top-k checks; one record per writer, overwritten under
    one id, fails `read-your-writes` and `fresh-write`; create ids `.` and `..` get no DELETE; a survivor answered
    under a deleted memory's id, or two kept memories saved under one id, fail the delete checks; another agent's
    memories returned under matching ids (ids allocated per agent) fail the top-k checks (10);
  - `sameSet` does not let ids that contain NUL collide (1);
  - t06: a named-folder search that drops the folder name fails `folder-null-or-absent`; foreign creates without an
    id fail `tag-topk-large-tenant` and `tagged-search`; unfiled notes returned in creation order fail
    `folder-null-or-absent` and `unfiled-search`; second-folder notes stored over first-folder notes under their
    ids, or unfiled notes stored over second-folder notes under their ids, or a search that answers every named
    folder with the first folder's notes, fail `folder-null-or-absent`; another tenant's notes returned under
    matching ids (ids allocated per tenant) fail `tagged-search` and `tag-topk-large-tenant` (7);
  - t07: an endpoint that ignores the exclusive `to`, deduplicates identical messages and counts `to` inclusively,
    or counts `to` inclusively behind an index that runs one write behind (overall, or per UTC month), fails
    `top-conversations-ties` and `top-groups`; creates that come back without an id or all under one id fail every t07
    check (5);
  - the hard details carry no expected values, the t07 hard and probe details carry no returned row even on a
    PASS, the t06 probe author details print no name (on a PASS, or with one wrong row), no t01, t06 or t07
    detail prints an id, name, folder value or response body the app returned and a failed request is recorded
    exactly as method, path and status (the marked values sit in the fields each endpoint reads: `results`, `days`,
    `conversations`; every case must reach the read phase and record every declared check), a primitive returned
    where an object is expected (a list entry, a whole list field, a GET body) leaves no returned value in any detail
    (only t01's write-phase recall over a string `results` may end a run before the read phase), and the t01 and t06
    probe details claim no restart (7);
  - the standalone driver, `gradeHard`, `runProbes` and the graders' command lines are gone (1).
  - Each test that pins a grader fix failed on the graders as they stood before that fix (run against an untouched
    copy of the commit before it). The failed-request form assertion pins wording, not a code change: it already
    held on the commit before.

The repository's root `pnpm test` does not reach this folder. Run it here.

## Source

The checks, their data, the request driver, the task contracts and the reference app are copied from Odin R&D's
agent-harness experiment (not yet published), dated 7 December 2026. The experiment is not in this repository, so its
paths are not links; paths and names inside the copied files refer to that experiment's layout. The experiment's
checker restarted the app between the write and the read phase; this tool does not, and the copied graders and data
comments no longer claim a restart. The experiment's standalone driver (it spawned the app, took any 200 on the port as
readiness and restarted it) and the graders' own command lines are removed from the copies: only this server's runner
drives a run. Two files are copied unchanged; sixteen were adapted here on 8 and 9 December 2026 to fix review
findings (redirects, bulk-write drain, id validation, grading gaps, answer-free feedback, the namespace size, the t07
paging cursor, the contracts' checking section, the reference app's port report, defect-name check, request-body
read and log-before-publish order, the removed standalone driver, a
second folder in the t06 hard data and messages at the exclusive `to` in both t07 top-conversation checks). Each file carries a
two-line header that says which of the two it is. `vendor/MANIFEST.json` records for each file its path inside the
experiment, `upstreamSha256` (the SHA-256 of the body as copied) and `sha256` (the body here), and for an adapted
file the list of changes. A test holds every body and header to the manifest. That is manifest consistency only: the
experiment is not published, so nothing here can prove that `upstreamSha256` is the experiment's file. `catalogue.mjs`
and `checks.mjs` are adapted from the experiment's check runner (2026-12-06): the catalogue drops anything that quotes
an answer, and the runner returns whitelisted results only.
