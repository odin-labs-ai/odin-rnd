# agent-checks-mcp

An MCP server (stdio) that lets a coding agent run held-out silent-failure checks against **its own running app**
before it says "done". The agent gets pass or fail per check and a symptom in plain words, for example *a memory
saved 0 ms ago was not found by recall with its own text*. It never gets the expected answers.

Pilot tooling, indicative. Each check was written to catch a failure that coding agents shipped silently in Odin
R&D's agent-harness experiment (not yet published): the visible tests were green and the app looked fine. The checks cover three task
contracts (agent memory, multi-tenant notes, chat-history analytics) and both store families the experiment built on:
MongoDB Atlas and PostgreSQL with pgvector.

Dated 7 December 2026. MCP SDK `@modelcontextprotocol/sdk` 1.32.2, pinned exactly. Node 22.

## First step

```bash
cd tools/agent-checks-mcp
pnpm install --frozen-lockfile
pnpm demo
```

`pnpm demo` starts the fixture embedder and a reference app (a JSON-file test fixture, no database), connects a real
MCP client to `server.mjs` over stdio and calls `run_checks` twice: against the correct reference, which comes back
GREEN, and with one named defect, which turns its check RED. `pnpm demo -- --task t01` does the same for agent memory
(about 15 s). Receipts: `receipts/2026-12-07/`.

## Add it to Claude Code

```bash
claude mcp add agent-checks -- node /absolute/path/to/odin-rnd/tools/agent-checks-mcp/server.mjs --embedder-port 7997
```

`--embedder-port 7997` also starts the fixture embedder inside the server process. Start your app with
`EMBED_URL=http://127.0.0.1:7997`. A second session with the same config reuses the embedder already on that port. If
something else holds the port, the server starts without an embedder and says so. Without the flag, run
`pnpm embedder` in this folder yourself; it stops with `EADDRINUSE` if port 7997 is already taken. The server exits when its client closes the connection.

The hard suite can run for minutes; Claude Code's default MCP tool timeout may be shorter. Raise it for the session,
for example `MCP_TOOL_TIMEOUT=900000 claude`. The server sends progress notifications at each stage and every 5 s of the
settle pause.

Other MCP clients use the same command over stdio: `node server.mjs [--embedder-port N]`.

## Tools

| Tool | Input | Returns |
|---|---|---|
| `list_checks` | `task?`, `suite?` | the checks (19 in all, by task and suite) and what a red result means; with `task`, also the contract text your app must implement. No answers, no patterns, no path into this folder |
| `run_checks` | `appUrl`, `task` (`t01`, `t06`, `t07`), `suite` (`probe`, `hard`), `settleMs?` (default 27000), `reqTimeoutMs?`, `allowNonLocal?` | verdict GREEN, RED or NOT COMPLETE; per check PASS, FAIL or NOT RUN; the symptom of each failure |
| `explain_check` | `id` | the silent failure the check catches, the store patterns that pass it (MongoDB Atlas or PostgreSQL/pgvector shapes, or a generic SQL shape), the named reference defects that prove it can say red |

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

`test/mcp-smoke.test.mjs` checks this on every run. It searches each tool result for `detail`, `want`, the
held-out dates and every expected value of the t07 data. Turning `detail` back on makes three tests fail.

## Limits

- **The app must embed with the fixture embedder.** The check data is built so that its vectors rank in a known order
  under that deterministic, offline embedder. Against a real embedding model, a red result means nothing.
- **No restart.** The server never builds, starts, stops or restarts your app. A mistake that only shows after a
  restart is invisible here: a delete or a write kept in memory only (reference defects `deletevolatile`, `memory`).
- **Data stays behind.** Every id carries the printed run namespace. t01 `hard` writes about 55,000 memories and t06
  `hard` about 15,000 notes. By default only `127.0.0.1`, `localhost` and `::1` are accepted; `allowNonLocal: true`
  is for a staging deployment you own, never production.
- **Three contracts only.** An app with a different API needs an adapter. None is built. The contract files are
  copied unchanged from the experiment. Their line about a visible `acceptance/<task>/accept.mjs` test refers to the
  experiment's workspace. That test is not part of this tool; `run_checks` with suite `probe` is the closest thing.
- **Held out from the tool results, not from the disk.** The data modules sit in `vendor/tasks/`. An agent that can
  read this folder can read the answers. Install the server outside the agent's workspace, and do not give the agent
  access to that folder.
- **The inputs reach your app.** A run sends the held-out inputs to the app, as any black-box test does, and they are
  the same on every run. An agent that tunes to logged requests is overfitting. The checks measure a mechanism, not a
  list of cases.
- **Reference defects are fixtures.** The reference app is a JSON file with exact search. Each named defect models
  one mistake as a store would make it. It is not a measurement of any store. The figures quoted in
  `explain_check` (the Atlas M10 lag, the PostgreSQL 17 planner switch) are single pilot observations from the
  experiment, and 20× numCandidates is a working value from one pilot app. The vendor's `$vectorSearch` page, as
  read on 7 December 2026, sets a maximum of 10,000 and says to experiment with the value until recall is good
  enough. This tool does not measure any of them. Funding: Atlas compute for this study was paid with credits provided by MongoDB. MongoDB had no say in the protocol, the checks or the results.
- One run at a time per server process.

## Tests

```bash
pnpm test     # 17 tests, about 8 s; no database, no network beyond 127.0.0.1, no model calls
```

- `test/mcp-smoke.test.mjs` is the MCP client over stdio. The correct reference is GREEN. Known red: defect
  `rownumber` turns exactly `top-groups` red (probe), and `denserank` turns exactly `top-conversations-ties` red
  (hard). Misuse and an unreachable app are covered, and so is the leak search described above.
- `test/embedder-flag.test.mjs` runs the Claude Code line as written (`--embedder-port`). A reference app on that
  embedder goes GREEN. A second server reuses the port, and a port held by something else does not stop the server.
  Closing stdin ends the process and frees the port.
- `test/catalogue.test.mjs` checks four things: the catalogue equals the vendored check lists; every known-red name is
  a defect of the reference fixture; the vendored files are byte-identical to their source (`vendor/MANIFEST.json`);
  error text is cleaned.

The repository's root `pnpm test` does not reach this folder. Run it here.

## Source

The checks, their data, the request driver, the task contracts and the reference app are vendored **unchanged** from
Odin R&D's agent-harness experiment (not yet published), dated 7 December 2026. The experiment is not in this
repository, so its paths are not links; paths and names inside the vendored files refer to that experiment's layout.
Each file carries a two-line attribution header. `vendor/MANIFEST.json` records each file's path inside the experiment
and the SHA-256 of the original, and a test holds them to it. `catalogue.mjs` and `checks.mjs` are adapted from the
experiment's check runner (2026-12-06): the catalogue drops anything that quotes an answer, and the runner returns
whitelisted results only. To change a check, change the experiment and vendor it again.
