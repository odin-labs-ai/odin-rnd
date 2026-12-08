# pgvector-filter-recall

Does a **filtered** pgvector HNSW query return what an exact scan returns? An HNSW scan collects its
`hnsw.ef_search` nearest rows first and applies the `WHERE` clause afterwards. When the filter keeps only a
small share of the table (one tenant, one project, one user), the query can come back with fewer than k rows, or
with none. pgvector 0.8 added `hnsw.iterative_scan` to keep scanning until the LIMIT is filled. This probe
measures recall@k and **under-fill** (the query returned fewer rows than exist) against the exact answer. It
covers several scope sizes, both iterative modes and off, several `ef_search` values and several index builds,
so you can see which settings hold up for your scope sizes.

What it runs, on seeded synthetic data (clustered unit vectors, rows assigned to named scopes):

- **exact**: the base table with no vector index and index scans off. This is the ground truth.
- **forced**: the HNSW index in every query (seqscan, bitmapscan and sort off). This is the worst case if the plan shifts.
- **planner**: the planner decides freely, and the report records whether it chose HNSW (`hnswPlans` in the JSON).
- **postfilter** (opt-in, `--include-postfilter`, known-red): "top-k first, filter after", the shape an app gets
  when it filters outside the vector query.
- **builds**: each build is a fresh copy of the same rows with its own HNSW index. The report shows recall
  min/median/max across builds and how many later builds fall outside build 1's 95% Wilson interval, because one
  build is not the answer.

## First step

```
cd tools/pgvector-filter-recall && pnpm install --frozen-lockfile
echo 'PG_URI=postgresql://<user>:<password>@127.0.0.1:5432/db' > pg.env && chmod 600 pg.env   # a THROWAWAY database, pgvector >= 0.8
PG_CONNECTION_FILE=./pg.env node bin/pgvector-filter-recall.mjs --fail-on-underfill
```

With the defaults (30,000 rows, 64 dims, scopes of 20 / 500 / 5000 rows plus filler, 50 queries per shape,
k 10, 3 builds) the run took 80 s on a laptop. **Expect exit 4 on the defaults**: the default grid includes
iterative scan off, which under-fills the small scopes, so the gate lists failing cells. That is the probe
working; read which cells fail and which settings hold. This folder's `.gitignore` keeps `*.env` files out of
git. Use `--rows`, `--scopes`, `--nq`, `--builds`, `--ef`,
`--iterative`, `--arms` to match your own table, and `--json FILE` for every cell and build. A connection string
on the command line is refused (exit 2). Use `PG_URI`, `PG_CONNECTION_FILE` or `--connection-file`.

Gates: `--fail-on-underfill` (any index-form cell under-fills in any build) and `--min-recall X` (any
index-form cell's minimum recall across builds is below X). Exit: 0 OK, 1 error, 2 usage, 4 gate failed. The
postfilter form is gated like the other index forms, so on the default scopes `--include-postfilter` with
`--fail-on-underfill` exits 4. That is intended: the form exists to prove the gate can go red. A scope as large as
the table, or `--min-recall 0` alone, lets it pass.

## Measured (2026-12-07, one laptop, Docker, PostgreSQL 17.12 + pgvector 0.8.7, defaults + `--include-postfilter`)

n = 50 queries per cell, 3 HNSW builds (m 16, ef_construction 64), k 10, synthetic rows. The figures are
recall min/median/max across builds and the worst build's under-filled queries:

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
  pass (exit 0). The fake throws on any statement outside the probe's create-only vocabulary, so a passing run
  also shows that the probe only creates.
- Live: the default run above exits 4 with 18 failing cells (6 forced/off, 3 planner/off, 9 postfilter). The
  live test asserts that iterative off and postfilter under-fill a 20-row scope while relaxed_order fills it,
  across 2 builds.

## Tests

```
node --test test/*.test.mjs                        # 10 tests; the live one skips without a database
PGFR_LIVE=1 PG_CONNECTION_FILE=./pg.env node --test test/*.test.mjs
```

## Cleanup

The probe only creates. Each run makes a new scratch schema (`pgfr_<time>_<random>`, refused if it already
exists) holding a base table plus one table copy per build, and the report names it. The probe never removes
anything. The simplest cleanup is to run against a throwaway container and stop it. On a shared database, have
its owner remove the named scratch schema with their usual admin tooling.
