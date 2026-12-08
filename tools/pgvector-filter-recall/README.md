# pgvector-filter-recall

Does a **filtered** pgvector HNSW query return what an exact scan returns? An HNSW scan collects its
`hnsw.ef_search` nearest rows first and applies the `WHERE` clause afterwards. When the filter keeps only a
small share of the table (one tenant, one project, one user), the query can come back with fewer than k rows, or
with none. pgvector 0.8 added `hnsw.iterative_scan`, which keeps scanning when the filter removes rows, up to its
own scan limits, so it can still return fewer rows than the LIMIT asks for. This probe
measures recall@k and **under-fill** (the query returned fewer rows than exist) against the exact answer. It
covers several scope sizes, both iterative modes and off, several `ef_search` values and several index builds,
so you can see which settings hold up for your scope sizes.

What it runs, on seeded synthetic data (clustered unit vectors, rows assigned to named scopes):

- **exact**: the base table with no vector index and index scans off. This is the ground truth.
- **forced**: seqscan, bitmapscan and sort off, to push every query onto the HNSW index. This is the worst case if
  the plan shifts. The settings are a request, not proof: every query's `EXPLAIN` is checked for the build's HNSW
  index, and a forced cell where any plan lacks it is marked `no-hnsw-plan` (`hnswEveryPlan: false` in the JSON)
  and fails whichever gate is set.
- **planner**: the planner decides freely, and the report records whether it chose HNSW (`hnswPlans` in the JSON).
- **postfilter** (opt-in, `--include-postfilter`, known-red): "top-k first, filter after", the shape an app gets
  when it filters outside the vector query.
- **builds**: each build is a fresh copy of the same rows with its own HNSW index. The report shows recall
  min/median/max across builds and how many later builds fall outside build 1's 95% Wilson interval, because one
  build is not the answer.

## First step

```
cd tools/pgvector-filter-recall && pnpm install --frozen-lockfile
umask 077 && : > pg.env
```

Open pg.env in an editor and add one line `PG_URI=postgresql://<user>:<password>@localhost/db`, pointing at a
THROWAWAY database with pgvector >= 0.8 already installed (run `CREATE EXTENSION vector;` yourself; the probe checks
for it, exits 1 when it is missing, and never installs it). The password then never appears on a command line or in
shell history.
`umask 077` makes a NEW pg.env owner-only from the start; `: >` keeps the mode of a pg.env that already existed,
so check an old one with `ls -l pg.env`. Then:

```
PG_CONNECTION_FILE=./pg.env node bin/pgvector-filter-recall.mjs --fail-on-underfill
```

With the defaults (30,000 rows, 64 dims, scopes of 20 / 500 / 5000 rows plus filler, 50 queries per shape,
k 10, 3 builds) the run took 80 s on a laptop. **Expect exit 4 on the defaults**: the default grid includes
iterative scan off, which under-fills the small scopes, so the gate lists failing cells. That is the probe
working; read which cells fail and which settings hold. This folder's `.gitignore` keeps `*.env` files out of
git. Use `--rows`, `--scopes`, `--nq`, `--builds`, `--ef`,
`--iterative`, `--arms` to match your own table, and `--json FILE` for every cell and build. A connection string
on the command line is refused (exit 2). Use exactly one source: `PG_URI`, or a connection file
(`--connection-file`, else `PG_CONNECTION_FILE`). `PG_URI` together with a connection file is refused before
connecting (exit 2, "two connection sources; unset one"), so an inherited `PG_URI` never overrides the file you
named. An option that needs a value refuses another option in its place (`--json --fail-on-underfill` exits 2).

Gates: `--fail-on-underfill` (any index-form cell under-fills in any build) and `--min-recall X` (any
index-form cell's minimum recall across builds is below X). With either gate set, a forced cell that is
`no-hnsw-plan` also fails, because its recall came from another plan. Without a gate flag the report still marks
such cells and the exit stays 0. Exit: 0 OK, 1 error, 2 usage, 4 gate failed. The
postfilter form is gated like the other index forms, so on the default scopes `--include-postfilter` with
`--fail-on-underfill` exits 4. That is intended: the form exists to prove the gate can go red. A scope as large as
the table, or `--min-recall 0` alone, lets it pass, as long as every forced cell used HNSW in every plan.

Recall scoring: a returned row is a hit when it is in the exact top-k. When the exact answer is a full k rows, a
returned row outside it at the k-th distance (within 1e-6) is an equal-distance swap and counts as a hit only in
place of a missing exact row that is itself at the k-th distance; it never covers a strictly closer missed row.

## Measured (2026-12-07, one laptop, Docker, PostgreSQL 17.12 + pgvector 0.8.7, defaults + `--include-postfilter`)

n = 50 queries per cell, 3 HNSW builds (m 16, ef_construction 64), k 10, synthetic rows. The figures are
recall min/median/max across builds and the worst build's under-filled queries.

This table was measured before two changes of 2026-12-08 and has not been measured again since: (1) tie credit
now covers only missing rows at the k-th distance (before, a boundary tie could stand in for a closer missed row).
On the same query results the new rule scores equal or lower recall; a new run also builds new indexes, so its
figures can move either way within the build spread. (2) A forced cell now fails the gate unless every query's
plan used the HNSW index. That run already counted HNSW plans per query (the planner row shows them), but nothing
failed on the count, and the forced rows below do not show theirs, so they are not proof that HNSW served every
forced query.

| Cell | 20-row scope | 500-row scope | 5000-row scope | unfiltered |
|---|---|---|---|---|
| forced, iterative off, ef 40 | 0.022, 50/50 short (39 empty) | 0.392-0.402, 50/50 short | 0.972-0.974, 0 short | 0.988-0.992 |
| forced, iterative off, ef 200 | 0.124, 50/50 short | 0.948-0.968, 7/50 short | 1.000 | 0.998-1.000 |
| forced, relaxed_order, ef 40 | 0.990-0.992, 0 short | 0.998-1.000, 0 short | 0.972-0.974 | 0.988-0.992 |
| forced, strict_order, ef 40 | 0.946-0.952, 0 short | 0.970-0.990, 0 short | 0.972-0.974 | 0.988-0.992 |
| planner, iterative off, ef 40 | 1.000 (planner used the scope btree, 0/50 HNSW) | 0.392-0.402, 50/50 short (planner chose HNSW 50/50) | 0.972-0.974 | 0.988-0.992 |
| postfilter (known-red), ef 40 | 0.000, 50/50 empty | 0.100, 50/50 short | 0.608, 50/50 short | n/a |

What this run shows on this data: with iterative scan off, a 500-row scope under-filled every query, **even when
the planner was free to choose**, because it picked HNSW. The 20-row scope was safe under the planner only
because the planner picked the btree. Iterative scan removed under-fill in every cell. This is one host, one
synthetic distribution and one pgvector version, so the result is indicative. Run the probe with your own scope
sizes before relying on it.

## Known-red proof

- Unit tests (no database) run the whole probe against `test/fake-pg.mjs`, an in-memory client that models the
  documented post-filter behaviour. With iterative off, the 15-row scope must under-fill, the postfilter form
  must come back short, and the CLI gate must exit 4. With relaxed_order, every scope must fill and the gate must
  pass (exit 0). The fake throws on any statement that is not wholly one of the probe's create-only statement
  shapes (`test/create-only.mjs`, anchored patterns, so a trailing second statement is refused), and a test runs
  every statement of a full run through the same check, so a passing run also shows that the probe only creates.
  The fake can also report a forced plan that falls back to an exact scan: a test proves such cells score perfect
  recall, are marked `no-hnsw-plan`, and fail the gate (exit 4).
- Live: the default run above exited 4 with 18 failing cells (6 forced/off, 3 planner/off, 9 postfilter),
  measured before a forced cell could fail on its HNSW plan count. The live test asserts that iterative off and postfilter
  under-fill a 20-row scope while relaxed_order fills it, across 2 builds, and that every forced cell used the
  HNSW index in every plan.

## Tests

```
node --test test/*.test.mjs                        # 13 tests; the live one skips unless PGFR_LIVE=1
PGFR_LIVE=1 PG_CONNECTION_FILE=./pg.env node --test test/*.test.mjs   # fails, not skips, on a missing or double connection
```

## Cleanup

The probe only creates. Each run makes a new scratch schema (`pgfr_<time>_<random>`, refused if it already
exists) holding a base table plus one table copy per build, and the report names it. The report tells you to
remove the schema only when this run's `CREATE SCHEMA` succeeded (`schemaCreated: true` in the JSON). A run
refused because the schema already exists says it created no scratch schema, and that schema is not the probe's. The probe never removes
anything. The simplest cleanup is to run against a throwaway container and stop it. On a shared database, have
its owner remove the named scratch schema with their usual admin tooling.
