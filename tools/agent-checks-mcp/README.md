# agent-checks-mcp

An MCP server (stdio) that lets a coding agent run held-out silent-failure checks against **its own running app**
before it says "done". The agent gets pass or fail per check and a symptom in plain words, for example *a memory
saved 0 ms ago was not found by recall with its own text*. It never gets the expected answers.

Pilot tooling, indicative. Each check was written to catch a failure that coding agents shipped silently in Odin
R&D's agent-harness experiment (not yet published): the visible tests were green and the app looked fine. The checks cover three task
contracts (agent memory, multi-tenant notes, chat-history analytics) and both store families the experiment built on:
MongoDB Atlas and PostgreSQL with pgvector.

Dated 7 December 2026, revised 8 December 2026 (review fixes; the ones made to copied files are listed in
`vendor/MANIFEST.json`). MCP SDK `@modelcontextprotocol/sdk` 1.32.2, pinned exactly. Node 22.

## First step

```bash
cd tools/agent-checks-mcp
pnpm install --frozen-lockfile
pnpm demo
```

`pnpm demo` starts the fixture embedder and a reference app (a JSON-file test fixture, no database), connects a real
MCP client to `server.mjs` over stdio and calls `run_checks` twice: against the correct reference, which must come
back GREEN, and with one named defect, which must turn exactly the checks that list it as known-red RED (the demo
compares the failed check ids, and exits 1 on any other outcome). `pnpm demo -- --task t01` does the same for agent
memory; add `--suite hard` for the hard suite. Receipts of all six runs (three tasks, both suites) and of `pnpm test`:
`receipts/2026-12-08/`, recorded on 8 December 2026 with the command at the top of each file (the clone's absolute
path is shown as `<clone>`; on one laptop the t01 probe demo took 25 s and the t01 hard demo 111 s).

## Add it to Claude Code

```bash
claude mcp add agent-checks -- node /absolute/path/to/odin-rnd/tools/agent-checks-mcp/server.mjs --embedder-port 7997
```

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

Other MCP clients use the same command over stdio: `node server.mjs [--embedder-port N]`.

## Tools

| Tool | Input | Returns |
|---|---|---|
| `list_checks` | `task?`, `suite?` | the checks (19 in all, by task and suite) and what a red result means; with `task`, also the contract text your app must implement. No answers, no patterns, no path into this folder |
| `run_checks` | `appUrl` (on this machine), `task` (`t01`, `t06`, `t07`), `suite` (`probe`, `hard`), `settleMs?` (default 27000), `reqTimeoutMs?` | verdict GREEN, RED or NOT COMPLETE; per check PASS, FAIL or NOT RUN; the symptom of each failure |
| `explain_check` | `id` | the silent failure the check catches, the store patterns that pass it (MongoDB Atlas or PostgreSQL/pgvector shapes, or a generic SQL shape), the named reference defects it was written to catch (`knownRedReferenceDefects`), and which of those this folder's tests or demo run and see turn it red (`exercisedHere`) |

The loop for an agent: read the contract (`list_checks {task}`; the same text is in `contracts/<task>.md`), implement it, start the app, `run_checks` with suite
`probe` while iterating, `explain_check` for each FAIL, fix the mechanism, restart the app, run again. Before calling
the work done, run suite `hard`.

`run_checks` writes, waits `settleMs`, then reads. The default 27 s is the pause every grading run in the experiment
used, so a store whose index catches up within it is not marked red for that alone. Use `settleMs: 0` to see
read-your-writes and delete behaviour with no grace at all.

## What it keeps from the agent

- A check's `detail` string is never returned. Several quote the expected answer.
- A run error is reduced to the method, the first path segment and the status code. The request carries held-out
  question text, and the app's response body is not echoed.
- No tool result names a path into this folder. The contract comes back as text with its attribution header
  removed, so the agent never needs this folder. The one path left in the contract text is the experiment
  workspace's sample command (`node acceptance/<task>/accept.mjs`), which is not part of this tool.

`test/mcp-smoke.test.mjs` checks this on every run. It searches each tool result's text as sent, and its parsed
payload, for `detail`, `want`, the held-out dates and every expected row and value of the t07 data; a test plants an
expected row in a result and checks that the search fails. Turning `detail` back on makes tests fail.

## Limits

- **The app must embed with the fixture embedder.** The check data is built so that its vectors rank in a known order
  under that deterministic, offline embedder. Against a real embedding model, a red result means nothing.
- **No restart.** The server never builds, starts, stops or restarts your app. A mistake that only shows after a
  restart is invisible here: a delete or a write kept in memory only (reference defects `deletevolatile`, `memory`).
- **This machine only.** `appUrl` must name `127.0.0.1`, `::1` or `localhost`, with no query, fragment or
  credentials. There is no argument to widen this. No request follows a redirect (the health request and every check
  request use `redirect: 'error'`), so a run cannot be sent on to another host.
- **Data stays behind.** Every id carries the printed run namespace, 96 random bits per run (reuse is not checked).
  t01 `hard` writes about 55,000 memories and t06 `hard` about 15,000 notes. Use a scratch store.
- **Three contracts only.** An app with a different API needs an adapter. None is built. The contract files are
  adapted from the experiment (the changes are listed in `vendor/MANIFEST.json`: the run-namespace sentence, and a
  paging cursor for t07 that keeps messages sharing a timestamp). Their line about a visible `acceptance/<task>/accept.mjs` test refers to the
  experiment's workspace. That test is not part of this tool; `run_checks` with suite `probe` is the closest thing.
- **Held out from the tool results, not from the disk.** The data modules sit in `vendor/tasks/`. An agent that can
  read this folder can read the answers. Install the server outside the agent's workspace, and do not give the agent
  access to that folder.
- **The inputs reach your app.** A run sends the held-out inputs to the app, as any black-box test does, and they are
  the same on every run. An agent that tunes to logged requests is overfitting. The checks measure a mechanism, not a
  list of cases.
- **Reference defects are fixtures.** The reference app is a JSON file with exact search. Each named defect models
  one mistake as a store would make it. It is not a measurement of any store. A defect listed as known-red for a check
  is the mistake the check was written to catch; this folder runs seven such pairings (`EXERCISED_PAIRINGS` in
  `catalogue.mjs`, reported as `exercisedHere`). The other pairings are not run here. The figures quoted in
  `explain_check` (the Atlas M10 lag, the PostgreSQL 17 planner switch) are single pilot observations from the
  experiment, and 20× numCandidates is a working value from one pilot app. The vendor's `$vectorSearch` page, as
  read on 7 December 2026, sets a maximum of 10,000 and says to experiment with the value until recall is good
  enough. This tool does not measure any of them. Funding: Atlas compute for this study was paid with credits provided by MongoDB. MongoDB had no say in the protocol, the checks or the results.
- One run at a time per server process.

## Tests

```bash
pnpm test     # node --test test/*.test.mjs: 31 tests, about 20 s on one laptop; no database, no network beyond 127.0.0.1, no model calls
```

A bare `node --test` in this folder runs the same 31 tests: the reference app and its launcher sit in `fixtures/`,
outside the test discovery tree.

- `test/mcp-smoke.test.mjs` is the MCP client over stdio. The correct reference is GREEN. Known red: defect
  `rownumber` turns exactly `top-groups` red (probe), and `denserank` turns exactly `top-conversations-ties` red
  (hard). Misuse (including `allowNonLocal`, a fragment URL and an inherited task name) and an unreachable app are
  covered, and so is the leak search described above, with a planted row it must catch.
- `test/embedder-flag.test.mjs` runs the Claude Code line as written (`--embedder-port`). A reference app on the
  server's own embedder goes GREEN. Two servers started together on one port each bind their own embedder, and the
  second keeps working after the first exits. A port held by something else makes the server take a free port.
  Closing stdin ends the process and frees the port.
- `test/guards.test.mjs` pins the review fixes: a 302 or 307 to another port reaches nothing there; a failed bulk
  write returns only after the writes in flight finish; missing ids never compare equal and k=1 means one result
  (t01); every written note must come back once, and a cross-tenant author table fails (t06); the t07 probe grades
  full ids and its feedback carries no expected values; the reference app pages with the t07 cursor.
- `test/catalogue.test.mjs`: the catalogue equals the vendored check lists; every known-red name is a defect of the
  reference fixture and no restart-only defect is listed; no symptom states an expected count; the copied files match
  `vendor/MANIFEST.json` (manifest consistency, see Source); error text is cleaned; the argument guards hold.

The repository's root `pnpm test` does not reach this folder. Run it here.

## Source

The checks, their data, the request driver, the task contracts and the reference app are copied from Odin R&D's
agent-harness experiment (not yet published), dated 7 December 2026. The experiment is not in this repository, so its
paths are not links; paths and names inside the copied files refer to that experiment's layout. Five files are copied
unchanged; thirteen were adapted here on 8 December 2026 to fix review findings (redirects, bulk-write drain, id
validation, grading gaps, answer-free probe feedback, the namespace size, the t07 paging cursor). Each file carries a
two-line header that says which of the two it is. `vendor/MANIFEST.json` records for each file its path inside the
experiment, `upstreamSha256` (the SHA-256 of the body as copied) and `sha256` (the body here), and for an adapted
file the list of changes. A test holds every body and header to the manifest. That is manifest consistency only: the
experiment is not published, so nothing here can prove that `upstreamSha256` is the experiment's file. `catalogue.mjs`
and `checks.mjs` are adapted from the experiment's check runner (2026-12-06): the catalogue drops anything that quotes
an answer, and the runner returns whitelisted results only.
