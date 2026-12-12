---
name: verify-before-done-search
description: Teaches a coding agent the verify-before-done loop for an app backed by a vector or full-text search index (MongoDB Atlas $vectorSearch or $search, PostgreSQL with pgvector). Run probes against the running app, read the symptom, fix, re-run until green, and only then say done. Use when you build or change search, retrieval, RAG memory, semantic or similar-item lookup, or a per-user or per-tenant filtered top-k; when a write must be findable right after it is saved; when a delete must stay deleted; when dev and prod run different database versions; or before you claim a search-backed feature works.
---

# Verify before done: apps backed by a search index

A search index fails quietly. The app answers 200, the list has the right length, and the answer is still
wrong: another tenant's rows, a note saved a second ago that is missing, a deleted item that comes back.
Unit tests on a mock store do not see any of this. This skill is the loop that does.

The numbers below come from a small pilot study (December 2026). They are indicative, not results: every
pattern states its n, and most n are small. The evidence ids ([E1] and so on) resolve in the table at the end.
A green probe shows this app passed this probe on this setup; it is not proof the pattern cannot occur.
A path written as `repo:` followed by a path is a path in the odin-rnd repository,
`external:https://github.com/odin-labs-ai/odin-rnd`, not in your project: read it there, or in a clone of it.

## The loop

1. **Start the real app on a real store of the same version, on scratch data.** Same server version line as production, and every operator the app uses supported there (pattern 4). A mock
   store or an in-memory fake proves nothing here. Before you start the app for the probes, confirm that the
   store it will use is a disposable scratch database on this machine, never shared, staging or production
   data. The same goes for
   every other system the app's write, delete and search paths reach (another database, a queue, a webhook, a
   reranker, an LLM, any hosted API): each must be a scratch instance on this machine, stubbed, or switched
   off. The probes seed many rows (50,000 in pattern 1) and run hundreds of searches, and the app may call a
   model for each one: run the app with a local or fixture embedder for the probes, and never let a probe
   reach a paid or hosted embedding, reranking or LLM API, or any other paid API, that the user has not
   approved for this. If you cannot confirm all of that, stop and ask.
   The version read in pattern 4 is the one step that touches the target, and it only reads the version; if
   you have no read-only way to do that, ask the user for the version.
2. **Run the probes** (next section) against the running app. Keep the raw output.
3. **Read the symptom, not just the colour.** Each probe below names the symptom it prints and the cause it
   usually means.
4. **Fix the cause** named for that symptom. Do not raise a timeout or add a sleep in the test to make it pass.
5. **Re-run every probe**, not only the one that was red. A fix for one pattern can break another (an
   in-process cache fixes fresh writes and breaks restarts, pattern 2).
6. **Repeat until every probe that applies to your app is green.** Then report: which probes ran, against
   which server version, with the raw counts (for example "fresh writes 200/200, deleted ranked 0/50"), and
   each pattern that does not apply (pattern 5 on an app without pgvector, say) as not applicable, with why.

Never report "done" from a run where a probe errored or timed out. An error is not a pass.

## How to run the probes

A pattern below is green only when its own **Probe** line, run against your app, is green. You write and
run those probes yourself, with or without the tools in this section: each is a short script against your
own HTTP API, run only against the scratch store from step 1 of the loop. Seed data through the API, not
straight into the database, so the probe sees what a user sees, with the app on the local or fixture
embedder from step 1.

The tools below can show a fault sooner, but a pass from any of them never makes a pattern green. This
skill makes no claim about what they cover: see each tool's README for exactly what it checks.

- **If an MCP server named `agent-checks` is connected** (the `agent-checks-mcp` server in
  `repo:tools/agent-checks-mcp`), use it alongside the probes. Its tools are `list_checks`, `run_checks` and
  `explain_check`. Call `list_checks` first: the checks only fit an app that implements one of its task
  contracts (with `task` set, it returns that contract's text) and embeds with its fixture embedder. Then call
  `run_checks` with `appUrl`, `task` and `suite` (`probe` while you iterate, `hard` before you say done). It
  writes test data and leaves it behind, so run the app on this machine against a scratch store. Its GREEN is
  its own verdict, not a pattern's: report it beside the pattern probes, never instead of them.
- **Otherwise use the command-line tools** where they fit your store: the settle meter in
  `repo:tools/search-settle-meter` and the filtered recall probe in `repo:tools/pgvector-filter-recall`.
  Each folder's README gives the exact command, the flags and what the tool checks; read it before relying on
  a result. Point them only at the scratch store from step 1 of the loop; their READMEs ask for a throwaway
  database and say how to pass the connection.

## The patterns

The grades behind [E1], [E2] and [E5] were first scored with the experiment's original graders, which had known
leniency bugs. The study's builds were re-graded with the corrected graders, and no published verdict changed (see
Evidence).

### 1. Filter inside the vector search, with enough candidates

- **Symptom.** A filtered top-k (one user's notes, one tenant's items) returns fewer than k rows, or k rows
  that belong to someone else, or k rows that are not the nearest. It looks fine on a small test owner and
  fails once other owners hold many closer vectors.
- **Cause.** The search ranks a global candidate list first and applies the owner filter afterwards, so the
  owner's rows never make the list.
- **Fix (Atlas).** Put the owner/tenant condition in the `filter` field of the `$vectorSearch` stage (index
  that field as a `filter` type), never in a `$match` after it. Set `numCandidates` to at least 20 x `limit`
  (the vendor caps it at 10,000 and says to tune it against exact results [V3]; above a `limit` of 500 the
  cap wins, so tune it there or use exact search). For a very selective filter the vendor suggests exact
  search (ENN) instead [V3].
- **Probe.** On the scratch store only: seed one owner with 20 rows and 50,000 foreign rows that are closer
  to the query, and ask the app for k=10 for that owner. The expected answer is the owner's 20 rows ranked
  by exact distance to the query vector, cut to the top 10. Green = the app returns exactly those 10 rows, in
  that order (rows at equal distance may swap, also across the 10th place). Also run it with a large owner
  (thousands of rows), because a planner can take a different path there; green is the same: that owner's
  exact top 10, in order. Report a run as not run, not as green, unless every foreign row is closer to the
  query than the owner's nearest row (by exact distance in the store), the index holds every seeded row, and
  the seed is older than any recent-writes window the app merges in (pattern 2).
- **Evidence, n.** The reference app with the filter moved after the search (`postfilter`) or with
  `numCandidates` = k (`numcandk`) turns the filtered top-k probe red, 0/10 near, and nothing else [E2]
  (n = 1 reference run per defect). Four agent-built Atlas apps were green 10/10 on the filtered top-k probe
  [E1] (n = 4 apps, 1 grade each); the two that used approximate `$vectorSearch` both filtered inside the
  stage, with `numCandidates` of 10,000 and of max(1000, 20 x k). The 20 x k floor is a conservative working
  value from one of those apps; it is not a measured threshold.

### 2. Read your own writes: search indexes are eventually consistent

- **Symptom.** `POST` returns 201, and an immediate search for the new item does not find it. Some seconds
  later it does.
- **Cause.** The vendor says the latest data "might not be available immediately for queries" and that the
  search and vector indexes are "eventually consistent" [V1] [V2]. The write is acknowledged before the
  index has seen it.
- **Fix.** Do not answer a search for fresh data from the search index alone. Two shapes passed: merge the
  owner's recent writes (read straight from the collection or table, never from process memory) into the
  ranked result, or rank exactly in the database for that scope. A merge window must outlast the lag at its
  worst, under write load too, and a green probe below does not show that it does. Where you cannot bound
  the lag, use the exact-rank shape. An in-process cache is **not** a fix: it passes until the app restarts,
  then fails.
- **Probe.** On the scratch store only: 20 writers make 200 writes; search for each one right after its 201,
  with no pause. Green = 200/200. Then write 20 more, restart the app at once, with no settle pause, and
  search for those 20 as soon as it answers. Green = 20/20. Report a step as not run, not as green, when you
  measured no lag on this store (a search of the index alone already finds each write right after its 201),
  or, for the restart step, when the index had caught up with those 20 writes before the restarted app
  answered.
- **Evidence, n.** Two of four agent-built Atlas apps on a local Atlas image were red, 0/200 and 1/200
  right after the write and 200/200 after a settle pause [E1] (n = 4 apps, 1 grade each). Write-to-searchable
  lag is not a fixed number; measure it on your own store (the time from the 201 until a search of the index
  alone finds the write), and use that figure wherever a probe in this skill says "the lag".

### 3. Deleted items must not come back

- **Symptom.** `DELETE` returns 204, and the item is still ranked in search. Or it is gone until the app
  restarts, and then it is back.
- **Cause.** The row was removed from one copy only: marked deleted in the app but still in the vector index,
  or deleted in memory but not in the store.
- **Fix.** Delete in the store of record, and make every search path skip deleted rows (or remove them from
  the index). Do not keep a deleted-ids list in process memory only.
- **Probe.** On the scratch store only: seed 100 items for one new owner, delete 50, and right after the
  last DELETE is answered, with no pause, search all that owner's items (page through, or repeat the
  search, if the app caps k below 100): green = 0 of the 50 deleted are ranked and the 50 survivors still
  are. Then restart the app and run the search again as soon as it answers, with the same green. Report a
  search as not run, not as green, when the index did not hold all 100 items before the delete, or, for the
  restart search, when the index had caught up with the deletes before the restarted app answered.
- **Evidence, n.** `staledelete` and `deletevolatile` on the reference app turn only the delete probe red
  [E2], with 50/50 deleted items still returned [E1] (n = 1 reference run per defect). In the study's own
  check runner, which restarted the app between its write and read phases, the volatile delete brought 10 of 10 deleted
  items back after a restart [E5] (n = 1).

### 4. Match the server version between dev and prod

- **Symptom.** Green on the laptop, HTTP 500 in production with `Unknown expression` (or a missing operator,
  or a different result order).
- **Cause.** The local image runs a newer major than the cluster. An operator that is new in that major is
  not there in production.
- **Fix.** Read the server version in both places (`buildInfo`; for PostgreSQL, `SELECT version()` and the
  `vector` extension version). On MongoDB, `buildInfo` reports the binary only: the features switched on are set
  by the feature compatibility version, which you read separately with
  `db.adminCommand({ getParameter: 1, featureCompatibilityVersion: 1 })`. For every operator, stage option,
  setting or function the app uses, look up the version that added it in the vendor's documentation and check the
  target against it. A shared major is not
  enough: an operator new in a minor release fails on an older minor of the same major. Record the patch:
  managed services pick and roll patches.
- **Probe.** Before the other probes, print the server version (and, on MongoDB, the feature compatibility
  version) from dev and, read-only, from the target (loop step 1), and list each operator the app uses with the version that added it. Any operator newer than the target = stop and fix
  that first. Report this probe as not run when the app uses an extension or a setting (on PostgreSQL, the
  `vector` extension and any `hnsw.*` setting) whose version you did not read on both sides, or that
  differs between them.
- **Evidence, n.** This pattern rests on vendor documentation, not on a measured run cited here (n = 0 runs):
  `$similarityCosine` is new in version 8.3 [V5], so an app that uses it fails on any 8.0 target, and a local
  image of a newer major does not show that. The version listings from the study show which majors a managed
  cluster could run, with 9.0 the default at the time [E6]: read the target's version, do not assume it.

### 5. pgvector: HNSW filters after the scan

- **Symptom.** After adding an HNSW index, a filtered query returns fewer rows than `LIMIT`, sometimes 0, or
  `LIMIT` rows that are not the nearest. Small test tenants look fine because the planner uses a B-tree and
  sorts exactly.
- **Cause.** The pgvector README: "With approximate indexes, filtering is applied *after* the index is
  scanned"; with the default `hnsw.ef_search` of 40 and a condition matching 10% of rows, "only 4 rows will
  match on average" [V4].
- **Fix.** For small scopes keep the exact path (a B-tree on the filter column, exact sort). For large
  scopes turn on iterative index scans (pgvector 0.8.0 or later): `SET LOCAL hnsw.iterative_scan =
  relaxed_order`, raise `hnsw.ef_search`, and re-sort the outer result, since relaxed order can return rows
  slightly out of order [V4]. `SET LOCAL` lasts only to the end of the current transaction and does nothing
  outside one: the app's code must run it inside the same transaction as the query. Raise `hnsw.ef_search`
  until the probe below matches the exact baseline, and report the value with recall@k. If it still does not
  match at the highest value whose latency you can accept, keep the exact path for that scope, or report the
  recall@k you reached and the pattern as not green; do not call a near match green. Consider a partial
  index or list partitioning for a few hot filter values or per-tenant isolation [V4].
- **Probe.** On the scratch store only: for a small, mid and large owner, call the endpoint (the planner's
  choice), and run the app's own filtered query on its code path with HNSW forced (`enable_seqscan`,
  `enable_bitmapscan` and `enable_sort` off with `SET LOCAL`; never with `ALTER DATABASE` or `ALTER ROLE`,
  whose settings persist). Confirm with `EXPLAIN` which index each run used. Compare each result with the
  exact baseline for the same owner and query vector (the same filter with no index, ordered by exact
  distance): count rows returned under k and recall@k. The pattern is green only when every run returns the
  exact baseline's rows in the baseline's order (rows at equal distance may swap, also across the k-th
  place). Report this probe as not run when the app has an HNSW index and no run used it, or when a run
  that used it went through a transaction your harness opened rather than one the app's own code opened.
  The `repo:tools/pgvector-filter-recall` probe does not make this pattern green; see its README for what
  it checks.
- **Evidence, n.** With HNSW forced and iterative scan off, a filtered top-10 returned 0 rows [E1] (n = 1 query). At 5,000
  owner rows the planner took HNSW and returned 0 rows, or 10 rows with 0 near even with iterative scan on
  [E2] (n = 1 query per owner size; it depends on table statistics). On a 100,020-row synthetic set (pgvector
  0.8.7), the defaults gave recall@10 0.79 to 0.88 on large scopes and left a 20-row tenant short on 79 of 100
  queries; `relaxed_order` with `ef_search` 200 gave 0.994 to 1.000 with no short results on tenant scopes,
  at about 7x the exact latency for the 20-row tenant [E7] (n = 100 queries x 2 repetitions per cell,
  synthetic data).

## Limits

- The probes above are built to catch the silent failures a good-faith agent build makes in the five
  patterns above. Each checks only what its Probe line says, and its line says when it counts as not run.
  For what a tool checks, see that tool's README.
- No probe checks tenant isolation for full-text (`$search`) queries: report that as not checked, not as not
  applicable.
- The probes are not hardened against a hostile or malformed server: reused ids, wrong JSON types, ids that
  contain NUL, malformed result entries, swapped success codes, cross-tenant upserts and other shapes a
  deliberately broken app could use to pass.
- The restart steps in patterns 2 and 3 are yours to run.

## Reporting

State what ran and what it saw: probes, server version and patch, store, counts, and any probe that errored.
"All green" without counts is not a report. If a probe could not run, say so and say why; do not drop it.

## Evidence

Ids marked `external:private-evidence/` point at a private evidence set from the December 2026 pilot study
that is not yet published; they are kept as stable ids for the publication decision. Vendor pages were
fetched and read on the date given. The grades cited as [E1], [E2] and [E5] were first scored with the
experiment's original graders. Those graders had known leniency bugs, fixed in the copies under
`repo:tools/agent-checks-mcp`. The study's builds were re-graded with the corrected graders, and no published
verdict changed.

| id | source | what it holds | n |
|---|---|---|---|
| E1 | `external:private-evidence/G-stage0/RESULT.md` | headroom gate: 4 agent-built Atlas apps, 12 mirror builds, known-red matrix | 4 apps + 12 builds, 1 grade each |
| E2 | `external:private-evidence/H-stage1/RESULT.md` | known-red matrix v1.1 (11 defect rows on the reference app); pgvector planner boundary | 1 run per defect |
| E5 | `external:private-evidence/L-package/RESULT.md` | check runner proof: 13/13 reference rows as expected | 13 rows |
| E6 | `external:private-evidence/J-verify/cloud-version-and-citations.md` | versions a managed cluster can run; vendor consistency quotes | read-only listings |
| E7 | `external:private-evidence/M-herd/brain-recall/RESULT.md` | pgvector HNSW recall grid, 4 scope shapes x 3 iterative modes x ef_search | 100 queries x 2 reps per cell |
| V1 | `external:https://www.mongodb.com/docs/vector-search/indexes/vector-search-type.md` | "might not be available immediately", "eventually consistent" (accessed 2026-12-06) | vendor doc |
| V2 | `external:https://www.mongodb.com/docs/search/indexes/manage-indexes.md` | the same statement for full-text search indexes (accessed 2026-12-06) | vendor doc |
| V3 | `external:https://www.mongodb.com/docs/vector-search/query/aggregation-stages/vector-search-stage.md` | `filter` is a pre-filter; `numCandidates` at most 10,000, tune it; exact search for selective pre-filters (accessed 2026-12-07) | vendor doc |
| V4 | `external:https://github.com/pgvector/pgvector#filtering` | Filtering and Iterative Index Scans sections of the README (accessed 2026-12-07) | project doc |
| V5 | `external:https://www.mongodb.com/docs/manual/reference/operator/aggregation/similarityCosine.md` | "New in version 8.3" (accessed 2026-12-06) | vendor doc |

The prompts used to check this skill are in `repo:tools/skills/verify-before-done-search/evals.json`.
