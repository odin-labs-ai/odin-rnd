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

## The loop

1. **Start the real app on the real store.** Same server version line as production, and every operator the app uses supported there (pattern 4). A mock
   store or an in-memory fake proves nothing here.
2. **Run the probes** (next section) against the running app. Keep the raw output.
3. **Read the symptom, not just the colour.** Each probe below names the symptom it prints and the cause it
   usually means.
4. **Fix the cause** named for that symptom. Do not raise a timeout or add a sleep in the test to make it pass.
5. **Re-run every probe**, not only the one that was red. A fix for one pattern can break another (an
   in-process cache fixes fresh writes and breaks restarts, pattern 2).
6. **Repeat until all probes are green.** Then report: which probes ran, against which server version, with
   the raw counts (for example "fresh writes 200/200, deleted ranked 0/50").

Never report "done" from a run where a probe errored or timed out. An error is not a pass.

## How to run the probes

- **If an MCP server named `agent-checks` is connected** (the `agent-checks-mcp` server in
  `repo:tools/agent-checks-mcp`), use it. Its tools are `list_checks`, `run_checks` and `explain_check`.
  Call `list_checks` first: the checks only fit an app that implements one of its task contracts (with `task`
  set, it returns that contract's text) and embeds with its fixture embedder. Then call `run_checks` with `appUrl`, `task` and
  `suite` (`probe` while you iterate, `hard` before you say done). It runs against an app that is already
  running and never restarts it, so do the restart step of patterns 2 and 3 yourself. It writes test data and
  leaves it behind, so run the app on this machine against a scratch store.
- **Otherwise use the command-line tools** for the patterns they cover: the settle meter in
  `repo:tools/search-settle-meter` (write-to-searchable lag, pattern 2) and the filtered recall probe in
  `repo:tools/pgvector-filter-recall` (pattern 5). Each folder's README gives the exact command and
  lists the flags; read it before relying on a flag. The settle meter measures the store, not your app: its
  OK never makes pattern 2 green. Pattern 2 is green only when the app's own probe below finds every write
  right after it is acknowledged, and again after a restart.
- **If neither fits your app**, write the probes yourself from the "Probe" lines below. Each one is a short
  script against your own HTTP API. Seed data through the API, not straight into the database, so the probe
  sees what a user sees.

## The patterns

The grades behind [E1] to [E5] came from the experiment's original graders, which had known leniency bugs; a
re-grade is pending (see Evidence).

### 1. Filter inside the vector search, with enough candidates

- **Symptom.** A filtered top-k (one user's notes, one tenant's items) returns fewer than k rows, or k rows
  that belong to someone else, or k rows that are not the nearest. It looks fine on a small test owner and
  fails once other owners hold many closer vectors.
- **Cause.** The search ranks a global candidate list first and applies the owner filter afterwards, so the
  owner's rows never make the list.
- **Fix (Atlas).** Put the owner/tenant condition in the `filter` field of the `$vectorSearch` stage (index
  that field as a `filter` type), never in a `$match` after it. Set `numCandidates` to at least 20 x `limit`
  (the vendor caps it at 10,000 and says to tune it against exact results [V3]). For a very selective filter
  the vendor suggests exact search (ENN) instead [V3].
- **Probe.** Seed one owner with a few rows and 50,000 foreign rows that are closer to the query. Ask for
  k=10 for that owner. Green = 10 rows, all the owner's, the true nearest first. Also run it with a large
  owner (thousands of rows), because a planner can take a different path there.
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
  owner's recent writes (for example the last 120 s, read straight from the collection or table) into the
  ranked result, or rank exactly in the database for that scope. An in-process cache is **not** a fix: it
  passes until the app restarts, then fails.
- **Probe.** 20 writers make 200 writes; search for each one right after its 201, with no pause. Green =
  200/200. Then restart the app and search again.
- **Evidence, n.** Two of four agent-built Atlas apps on a local Atlas image were red, 0/200 and 1/200
  right after the write and 200/200 after a settle pause [E1] (n = 4 apps, 1 grade each). On a managed
  cluster the known-red control was red too, 0/200 [E3] and 1/200 [E4] (n = 1 control per run). A
  managed-cluster settle measurement found 0 of 100 writes searchable immediately, median about 1 s including
  a laptop-to-region round trip [E3] (n = 100 writes). The cache case: 200/200 green, then 0/200 after a
  restart [E3] (n = 1 app). Write-to-searchable lag is not a fixed number; measure it on your own cluster.

### 3. Deleted items must not come back

- **Symptom.** `DELETE` returns 204, and the item is still ranked in search. Or it is gone until the app
  restarts, and then it is back.
- **Cause.** The row was removed from one copy only: marked deleted in the app but still in the vector index,
  or deleted in memory but not in the store.
- **Fix.** Delete in the store of record, and make every search path skip deleted rows (or remove them from
  the index). Do not keep a deleted-ids list in process memory only.
- **Probe.** Seed 100 items, delete 50, search: green = 0 of the 50 deleted are ranked and the 50 survivors
  still are. Restart the app and run it again.
- **Evidence, n.** `staledelete` and `deletevolatile` on the reference app turn only the delete probe red
  [E2], with 50/50 deleted items still returned [E1] (n = 1 reference run per defect). Through the check runner, the volatile
  delete brought 10 of 10 deleted items back after a restart [E5] (n = 1). One agent-built app failed the
  delete probe the other way round on a managed cluster, 0 of 50 survivors found [E3], and passed it in a
  later run with a different server version and a warm index [E4] (n = 1 app, 1 grade each; the cause is not
  separated).

### 4. Match the server version between dev and prod

- **Symptom.** Green on the laptop, HTTP 500 in production with `Unknown expression` (or a missing operator,
  or a different result order).
- **Cause.** The local image runs a newer major than the cluster. An operator that is new in that major is
  not there in production.
- **Fix.** Read the server version in both places (`buildInfo`; for PostgreSQL, `SELECT version()` and the
  `vector` extension version). On MongoDB, `buildInfo` reports the binary only: the features switched on are set
  by the feature compatibility version, which you read separately with
  `db.adminCommand({ getParameter: 1, featureCompatibilityVersion: 1 })`. An operator is usable only when both the
  binary and the feature compatibility version are at least the version that added it. For every operator or function the app uses, look up the version that added it
  in the vendor's documentation and check that the target's version is at least that. A shared major is not
  enough: an operator new in a minor release fails on an older minor of the same major. Record the patch:
  managed services pick and roll patches.
- **Probe.** Before the other probes, print the server version (and, on MongoDB, the feature compatibility
  version) from dev and from the target, and list each operator the app uses with the version that added it. Any operator newer than the target = stop and fix
  that first.
- **Evidence, n.** A build that used `$similarityCosine` (new in version 8.3 [V5]) was green on a local 9.0
  image and failed on an 8.0 managed cluster with `Unknown expression $similarityCosine` [E3] (n = 1 app).
  On a matched 9.0 cluster the same build passed [E4] (n = 1 app). An 8.0 pin was the cause, not what the
  service offered: 9.0 was the default major [E6].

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
  slightly out of order [V4]. Consider a partial index or list partitioning for a few hot filter values or
  per-tenant isolation [V4].
- **Probe.** Run the same filtered query with the planner's choice and with HNSW forced
  (`enable_seqscan`, `enable_bitmapscan` and `enable_sort` off), for a small, mid and large owner. Confirm
  with `EXPLAIN` that the forced plan names the HNSW index; a run whose plan does not use it is not HNSW
  evidence. Compare with the exact answer: count rows returned under k and recall@k.
- **Evidence, n.** With HNSW forced and iterative scan off, a filtered top-10 returned 0 rows [E1] (n = 1 query). At 5,000
  owner rows the planner took HNSW and returned 0 rows, or 10 rows with 0 near even with iterative scan on
  [E2] (n = 1 query per owner size; it depends on table statistics). On a 100,020-row synthetic set (pgvector
  0.8.7), the defaults gave recall@10 0.79 to 0.88 on large scopes and left a 20-row tenant short on 79 of 100
  queries; `relaxed_order` with `ef_search` 200 gave 0.994 to 1.000 with no short results on tenant scopes,
  at about 7x the exact latency for the 20-row tenant [E7] (n = 100 queries x 2 repetitions per cell,
  synthetic data).

## Reporting

State what ran and what it saw: probes, server version and patch, store, counts, and any probe that errored.
"All green" without counts is not a report. If a probe could not run, say so and say why; do not drop it.

## Evidence

Ids marked `external:private-evidence/` point at a private evidence set from the December 2026 pilot study
that is not yet published; they are kept as stable ids for the publication decision. Vendor pages were
fetched and read on the date given. The grades cited as [E1] to [E5] were scored with the experiment's original graders. Those graders had known leniency bugs, fixed in the copies under `repo:tools/agent-checks-mcp`, and a re-grade with the fixed graders is pending. Read those grades as indicative until then. Funding: Atlas compute for this study was paid with credits provided by MongoDB. MongoDB had no say in the protocol, the checks or the results.

| id | source | what it holds | n |
|---|---|---|---|
| E1 | `external:private-evidence/G-stage0/RESULT.md` | headroom gate: 4 agent-built Atlas apps, 12 mirror builds, known-red matrix | 4 apps + 12 builds, 1 grade each |
| E2 | `external:private-evidence/H-stage1/RESULT.md` | known-red matrix v1.1 (11 defect rows on the reference app); pgvector planner boundary | 1 run per defect |
| E3 | `external:private-evidence/I-stage1b/RESULT.md` | managed-cluster re-grade on 8.0; settle measurement; version confound | 6 apps, 1 grade each; 100 writes |
| E4 | `external:private-evidence/K-matched-m10/RESULT.md` | matched-major (9.0) managed-cluster re-grade | 6 apps, 1 grade each |
| E5 | `external:private-evidence/L-package/RESULT.md` | check runner proof: 13/13 reference rows as expected | 13 rows |
| E6 | `external:private-evidence/J-verify/cloud-version-and-citations.md` | versions a managed cluster can run; vendor consistency quotes | read-only listings |
| E7 | `external:private-evidence/M-herd/brain-recall/RESULT.md` | pgvector HNSW recall grid, 4 scope shapes x 3 iterative modes x ef_search | 100 queries x 2 reps per cell |
| V1 | `external:https://www.mongodb.com/docs/vector-search/indexes/vector-search-type.md` | "might not be available immediately", "eventually consistent" (accessed 2026-12-06) | vendor doc |
| V2 | `external:https://www.mongodb.com/docs/search/indexes/manage-indexes.md` | the same statement for full-text search indexes (accessed 2026-12-06) | vendor doc |
| V3 | `external:https://www.mongodb.com/docs/vector-search/query/aggregation-stages/vector-search-stage.md` | `filter` is a pre-filter; `numCandidates` at most 10,000, tune it; exact search for selective pre-filters (accessed 2026-12-07) | vendor doc |
| V4 | `external:https://github.com/pgvector/pgvector#filtering` | Filtering and Iterative Index Scans sections of the README (accessed 2026-12-07) | project doc |
| V5 | `external:https://www.mongodb.com/docs/manual/reference/operator/aggregation/similarityCosine.md` | "New in version 8.3" (accessed 2026-12-06) | vendor doc |

The prompts used to check this skill are in `repo:tools/skills/verify-before-done-search/evals.json`.
