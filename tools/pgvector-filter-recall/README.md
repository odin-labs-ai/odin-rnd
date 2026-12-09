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
(umask 077 && set -C && : > pg.env)
```

That creates pg.env owner-only from the start, and stops with an error if pg.env already exists, so rerunning it
never empties a saved file (check an existing one with `ls -l pg.env`). Open pg.env in an editor and add one line
`PG_URI=postgresql://<user>:<password>@localhost:5432/db`, with your scratch server's port in place of 5432 (the
host, the port and the database must all be in it). Point it at a THROWAWAY database with pgvector >= 0.8 already
installed: run `CREATE EXTENSION vector;` yourself. The probe checks that the extension is installed and that the
`vector` type resolves on the connection's `search_path` (the extension's schema must be on it). It exits 1
before creating anything when either check fails, and it never installs the extension. The password then never
appears on a command line or in shell history. Then:

```
PG_CONNECTION_FILE=./pg.env node bin/pgvector-filter-recall.mjs --fail-on-underfill
```

With the defaults (30,000 rows, 64 dims, scopes of 20 / 500 / 5000 rows plus filler, 50 queries per shape,
k 10, 3 builds) the run took 80 s on a laptop. **Expect exit 4 on the defaults**: the default grid includes
iterative scan off, which under-fills the small scopes, so the gate lists failing cells. That is the probe
working; read which cells fail and which settings hold. This folder's `.gitignore` keeps `*.env` files out of
git. Use `--rows`, `--scopes`, `--nq`, `--builds`, `--ef`,
`--iterative`, `--arms` to match your own table, and `--json FILE` for every cell and build. `--json` names a NEW
file: the probe creates it before connecting and refuses (exit 2) a file that already exists, or the connection
file itself (also through a symlink or a hard link). It never overwrites a file. If the connection then fails, the
file holds a one-line error record. A run interrupted before it finishes (Ctrl-C) leaves the file empty, and the next
run refuses that name too: pick a new one.

Connection: a connection string on the command line is refused (exit 2). Use exactly one source: `PG_URI`, or a
connection file (`--connection-file`, else `PG_CONNECTION_FILE`). `PG_URI` together with a connection file is
refused before connecting (exit 2, "two connection sources; unset one"), so an inherited `PG_URI` never overrides
the file you named. A setting that is set but empty (`--connection-file ""`, `PG_URI=`, `PG_CONNECTION_FILE=`) is
refused (exit 2), so an unset shell variable never falls through to another source. So are a connection file that
cannot be read, a file with no `PG_URI=` line, a URI whose scheme is not `postgres://` or `postgresql://`, and a
URI that names no host, no port or no database (`postgresql://`, `postgresql://host/db`), because the driver
would take the missing part from `PGHOST`, `PGPORT` or `PGDATABASE` (exit 2). The host may be the URI's host or a
`host=` query parameter, the port the URI's port or a `port=` parameter; the database is the URI's path. A URI
that repeats a `host`, `port`, `dbname` or `database` parameter is refused too: the driver uses the last one, so
`?host=a&host=` would leave it an empty host. These messages name the setting, never its value or the file's path, so a URI
pasted into the wrong setting does not reach the terminal. A failed connection prints the source and the driver's
error code (for example `ECONNREFUSED`), not the driver's message. A connection attempt that has not completed
PostgreSQL startup after 10 seconds is abandoned and prints `could not connect using <source>` (exit 1). A connection lost during the run ends it with
exit 1 and the error `lost the connection from <source>` plus the driver's error code; the report (and the
`--json` file) is still written and names the scratch schema. The report names the connection source, not a host: the
host a URI shows is not always the one the driver uses (a `host=` query parameter wins).

Timeouts: the session starts with `lock_timeout` 30 s (a statement waiting on another session's lock, such as a
`CREATE SCHEMA` behind an open transaction, fails) and `statement_timeout` 1 hour (the defaults take about 80 s
in all; an HNSW build on a very large `--rows` can exceed the hour and then fails; the limits are fixed), and the driver gives up on a statement
with no answer after 1 hour and 1 minute. Both server settings are startup parameters, so the probe's own
`RESET ALL` keeps them. A statement that times out ends the run with exit 1 and the error in the report.

A run that fails part-way (a timeout, a lost connection, a failed build) still reports every cell it finished
measuring: each cell's `perBuild` lists the builds it was measured in, and the gate is not evaluated.

Arguments are parsed by node's `util.parseArgs` in strict mode: an unknown or misspelled option
(`--fail-on-underfil`, `-dry-run`) or a stray positional argument exits 2 before any file or database work. A
value may not be empty or start with `-` (`--json --fail-on-underfil` and `--json -x` exit 2). Numbers are plain
decimals: a blank, whitespace, hex or exponent value (`--min-recall ""`, `--k 0x10`, `--rows 3e4`) is refused
(exit 2), never read as 0, so an unset threshold variable cannot turn `--min-recall` into a gate that always
passes. An option given twice is refused, and so is a value repeated in `--arms`, `--iterative` or `--ef`
(`--ef 40,40`): it would record the same cell twice and count it as another build. Repeated `--scopes` sizes are
allowed, because each entry is its own named scope. A refusal names the option and the rule, never the value
given, and a `mongodb://` or `mongodb+srv://` URI anywhere on the command line is refused like a PostgreSQL one,
so a connection string pasted into the wrong option does not reach the terminal.

Gates: `--fail-on-underfill` (any index-form cell under-fills in any build) and `--min-recall X` (any
index-form cell's minimum recall across builds is below X). With either gate set, a forced cell that is
`no-hnsw-plan` also fails, because its recall came from another plan. Without a gate flag the report still marks
such cells and the exit stays 0. A cell that fails more than one check is counted and listed once, with each
reason (`gateFailures` in the JSON holds one entry per failing cell). Exit: 0 OK, 1 error, 2 usage, 4 gate failed. The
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
- Input handling: `test/classes.test.mjs` runs the CLI entry once per case of each input class (typo option,
  empty value, option-shaped value, blank number, repeated value or option, `--json` naming an existing file or the
  connection file directly or through a link, an unreadable connection file whose URI must not reach the terminal,
  a connect error, blank or unusable connection settings, a URI with a `host=` parameter): 42 cases. Each refused
  case asserts exit 2, that no client was made, that no file was created or changed, and that the output carries no
  path or password. On the code before this change 32 of the 42 fail; the other 10 were already refused.
- Connection target, timeout, lost connection and gate counting: `test/connection-and-gate.test.mjs` refuses
  seven URIs that name no host or no database (exit 2, no client made, even with `PGHOST` and `PGDATABASE` set),
  checks that the client is created with a finite connect timeout, drops the connection mid-run with a stub
  client that emits `error` the way node-postgres does (exit 1, a sanitized error, the scratch schema named), and
  checks that a cell failing two gates is counted and listed once. Its 13 refusal rows include a repeated `host=`
  (the last one empty), a repeated `port=` or `dbname=`, and URIs without a port, run with `PGPORT` set.
- Run safety: `test/run-safety.test.mjs` runs 12 argument rows (a `mongodb://` or `mongodb+srv://` URI in an
  option, and bad values in `--schema`, `--arms`, `--iterative`, `--rows`, `--ef`, `--min-recall`, `--noise`,
  `--json`), each asserting exit 2, no client made, and that the output does not carry the value. It checks that
  the client config carries the three timeouts and that the real driver sends `lock_timeout` and
  `statement_timeout` at startup. With the fake client, it checks that a lock timeout on `CREATE SCHEMA` fills the
  `--json` report, that a failure at the start of build two keeps build one's six cells, and that a `vector`
  type missing from the `search_path` stops the run before anything is created (exit 1).
- Live: the default run above exited 4 with 18 failing cells (6 forced/off, 3 planner/off, 9 postfilter),
  measured before a forced cell could fail on its HNSW plan count. The live test asserts that iterative off and postfilter
  under-fill a 20-row scope while relaxed_order fills it, across 2 builds, and that every forced cell used the
  HNSW index in every plan.
- Limits of the offline proof: the fake models plans and HNSW candidate sets coarsely (its forced plan follows
  the table name and session settings, not a recorded `CREATE INDEX`, and its non-iterative candidate cap is not
  applied to every query form), and the create-only check matches statement shapes, not which schema a write
  lands in. The live test is the authority on plans and recall.

## Tests

```
node --test test/*.test.mjs
```

That runs 90 tests; the live one skips unless `PGFR_LIVE=1`. To run it against the throwaway database in pg.env:

```
PGFR_LIVE=1 PG_CONNECTION_FILE=./pg.env node --test test/*.test.mjs
```

With `PGFR_LIVE=1` a missing or double connection fails the live test instead of skipping it.

## Cleanup

The probe only creates. Each run makes a new scratch schema (`pgfr_<time>_<random>`, refused if it already
exists) holding a base table plus one table copy per build, and the report names it. The report tells you to
remove the schema only when this run's `CREATE SCHEMA` succeeded (`schemaCreated: true` in the JSON). A run
refused because the schema already exists says it created no scratch schema, and that schema is not the probe's. The probe never removes
anything. The live test names the scratch schema it created in a test diagnostic. The simplest cleanup is to run against a throwaway container and stop it. On a shared database, have
its owner remove the named scratch schema with their usual admin tooling.
