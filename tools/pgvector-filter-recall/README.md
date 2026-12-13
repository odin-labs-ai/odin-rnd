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

From the root of the clone, install first. The parentheses keep your shell at the root:

```
(cd tools/pgvector-filter-recall && pnpm install --frozen-lockfile)
```

If the install failed, fix that and run it again; create nothing yet. When it exited 0, create the connection
file on its own, also from the root of the clone:

```
cd tools/pgvector-filter-recall && node -e "require('fs').closeSync(require('fs').openSync('pg.env', 'wx', 0o600))"
```

The create runs only when the `cd` succeeded, so pg.env is created inside the tool folder (whose `.gitignore` keeps
`*.env` out of git). It is an exclusive create (`wx`), owner-only (mode 0600): any path named pg.env that already
exists, a FIFO or a link included, makes it stop with an `EEXIST` error and nothing changed. Enter credentials ONLY
when this line exited 0 (no error printed). If it failed, enter nothing. Only when the error is Node's own message
for the create, `Error: EEXIST: file already exists, open 'pg.env'` (it names pg.env; it can only come after the
`cd` succeeded, so your shell is in the tool folder), is an existing pg.env in the way: it keeps its own owner,
type and permissions, which may expose a password typed into it, so rename it to a name that still ends in .env,
such as `mv pg.env pg-old.env` (the folder's .gitignore ignores `*.env`; a name like pg.env.old or pg.env.bak is
NOT ignored and could be committed with the password in it), then go back to the root of the clone and run the
create line again. Any other failure (the `cd`) is not about pg.env: change nothing, rename nothing; go back to
the root of the clone, fix the cause and run the create line again. Reusing an existing file is not supported.
After the create line exited 0, open pg.env in an editor and add one line
`PG_URI=postgresql://<user>:<password>@localhost:5432/db`, with your scratch server's port in place of 5432 (the
host, the port and the database must all be in it, each once). Point it at a THROWAWAY database with pgvector >= 0.8 already
installed in schema `public`: run `CREATE EXTENSION vector;` yourself (on a default database it lands in public).
The probe connects with `search_path` set to `pg_catalog,public` as a startup parameter (it overrides any role or
database default). An unqualified operator such as `<=>` is then looked up in pg_catalog and public only. Every
type name the probe writes is schema-qualified (`pg_catalog.int4`, `pg_catalog.text`, `public.vector`, the
operator class `public.vector_cosine_ops`, every cast), because PostgreSQL searches the session's temporary schema
(pg_temp) first for an unqualified type name whatever the search_path says: a temporary type named `text` cannot
stand in for the scratch table's column type. The membership check below still confirms that the type named
`vector` on the path is the vector extension's own. The probe's catalog reads are qualified with `pg_catalog`. Right after connecting it reads
`lock_timeout`, `statement_timeout` and `search_path` back on its own session and stops (exit 1, "the connection's
session settings differ from what the tool set at connect (...)") if any differs from what it set: the timeouts
by value (`30s` and `30000ms` are the same), `search_path` only as the exact text `pg_catalog,public` that
PostgreSQL echoes for the value the probe sent, with no space after the comma (any other spelling, spacing or
quoting is refused). It checks that
the extension is installed in `public` and that `vector` on that path resolves to a member of the vector extension
(an extension-membership record in `pg_catalog.pg_depend`). It exits 1 before creating anything when a check
fails, and it never installs the extension. The probes assume the database's public schema is not writable by an untrusted user.
The password then never appears on a command line or in shell history. Then:

```
PG_CONNECTION_FILE=./pg.env node bin/pgvector-filter-recall.mjs --fail-on-underfill
```

With the defaults (30,000 rows, 64 dims, scopes of 20 / 500 / 5000 rows plus filler, 50 queries per shape,
k 10, 3 builds) the run took 80 s on a laptop. **Expect exit 4 on the defaults**: the default grid includes
iterative scan off, which under-fills the small scopes, so the gate lists failing cells. That is the probe
working; read which cells fail and which settings hold. This folder's `.gitignore` keeps `*.env` files out of
git. Use `--rows`, `--scopes`, `--nq`, `--builds`, `--ef`,
`--iterative`, `--arms` to match your own table (`--ef-construction` must be at least twice `--m`, as pgvector
requires; a smaller pair exits 2 before any database work), and `--json FILE` for every cell and build. `--json`
names a NEW file. The probe first constructs the driver's client (the driver parses the URI and opens nothing; a
URI it cannot use exits 1 and claims no file), then creates the report file before connecting, and refuses (exit 2)
a file that already exists, or the connection file itself (also through a symlink or a hard link). It never
overwrites a file. If the connection then fails, the file holds a one-line error record. A run interrupted before it finishes (Ctrl-C) leaves the file empty, and the next
run refuses that name too: pick a new one.

Connection: a connection string on the command line is refused (exit 2). Use exactly one source: `PG_URI`, or a
connection file (`--connection-file`, else `PG_CONNECTION_FILE`). `PG_URI` together with a connection file is
refused before connecting (exit 2, "two connection sources; unset one"), so an inherited `PG_URI` never overrides
the file you named. `--connection-file` together with `PG_CONNECTION_FILE` is two sources as well: refused (exit
2, "two connection sources; unset one (--connection-file and env PG_CONNECTION_FILE)") before either file is read.
A setting that is set but empty (`--connection-file ""`, `PG_URI=`, `PG_CONNECTION_FILE=`) is
refused (exit 2), so an unset shell variable never falls through to another source. So are a connection file that
is not a regular file (a FIFO or a directory: the file is opened non-blocking and checked on that descriptor before
it is read, so a FIFO is refused at once instead of blocking), a connection file that cannot be read, a file with
no `PG_URI=` line, a URI holding a tab, carriage return or line feed (the driver re-encodes the original string,
so such a character could hide inside a parameter name), a URI whose scheme is not `postgres://` or `postgresql://`, and a
URI that names no host, no port or no database (`postgresql://`, `postgresql://host/db`), because the driver
would take the missing part from `PGHOST`, `PGPORT` or `PGDATABASE` (exit 2). The host is either the URI's host or
a `host=` query parameter, never both (a `host=` parameter would silently win); the port likewise the URI's port
or a `port=` parameter, never both, and a decimal from 1 to 65535; the database is the URI's path. The only query
parameters accepted are `host`, `port` and `sslmode`, each at most once and spelled literally (a
percent-encoded name such as `p%6Frt` is refused: the driver may not decode it). Any other (`options=`,
`statement_timeout=`, `dbname=`, `sslrootcert=` ...) is refused with exit 2: node-postgres lets connection-string
settings override the client's own, so one could switch off the session timeouts below. These messages name the setting, never its value or the file's path, so a URI
pasted into the wrong setting does not reach the terminal. A failed connection prints the source and the driver's
error code (for example `ECONNREFUSED`), not the driver's message. The same holds during the run: the report
(text and JSON) prints the probe's own messages in full, and for any database or driver error only its code
(`the run stopped on a database or driver error (<SQLSTATE or code>)`; `the run stopped on an error with no
message (<code>)` when the error carries no message), because a database message can name the database, host or
user. A connection attempt that has not completed
PostgreSQL startup after 10 seconds is abandoned and prints `could not connect using <source>` (exit 1). A connection lost during the run ends it with
exit 1 and the error `lost the connection from <source>` plus the driver's error code; the report (and the
`--json` file) is still written and names the scratch schema. A close of the connection that fails is an error
too: exit 1 with `could not close the connection from <source>` plus the code, appended after `; ` to any earlier
error (a probe error or a lost connection), so both are in the text and the JSON; the measured cells stay in the
report and the gate is not evaluated. The close is bounded: if it has not finished after 10 seconds, the socket is
destroyed and the close counts as failed (`(CLOSE_TIMEOUT)`), so a peer that stops answering at the end cannot
keep the report from being written. The report names the connection source, not a host.

Timeouts: the session starts with `lock_timeout` 30 s (a statement waiting on another session's lock, such as a
`CREATE SCHEMA` behind an open transaction, fails) and `statement_timeout` 1 hour (the defaults take about 80 s
in all; an HNSW build on a very large `--rows` can exceed the hour and then fails; the limits are fixed), and the driver gives up on a statement
with no answer after 1 hour and 1 minute. Both server settings are startup parameters, so the probe's own
`RESET ALL` keeps them; the run reads them back before any DDL (First step). A statement that times out ends the run
with exit 1 and the error in the report.

A run that fails part-way (a timeout, a lost connection, a failed build) still reports every cell it finished
measuring: each cell's `perBuild` lists the builds it was measured in, and the gate is not evaluated.

Arguments are parsed by node's `util.parseArgs` in strict mode: an unknown or misspelled option
(`--fail-on-underfil`, `-dry-run`) or a stray positional argument exits 2 before any file or database work; an
unknown option prints the constant `unknown option (see --help)`, never the token. A
value may not be empty or start with `-` (`--json --fail-on-underfil` and `--json -x` exit 2). Numbers are plain
decimals: a blank, whitespace, hex or exponent value (`--min-recall ""`, `--k 0x10`, `--rows 3e4`) is refused
(exit 2), never read as 0, so an unset threshold variable cannot turn `--min-recall` into a gate that always
passes. An option given twice is refused, and so is a value repeated in `--arms`, `--iterative` or `--ef`
(`--ef 40,40`): it would record the same cell twice and count it as another build. Repeated `--scopes` sizes are
allowed, because each entry is its own named scope. A refusal names the option and the rule, never the value
given, and a `postgres://`, `postgresql://`, `mongodb://` or `mongodb+srv://` scheme anywhere in any argument
(also glued to an option name, as in `--connection-filepostgresql://...`) is refused as a connection string on the
command line, so a connection string pasted into the wrong place does not reach the terminal.

Gates: `--fail-on-underfill` (any index-form cell under-fills in any build) and `--min-recall X` (any
index-form cell's minimum recall across builds is below X). With either gate set, a forced cell that is
`no-hnsw-plan` also fails, because its recall came from another plan. Without a gate flag the report still marks
such cells and the exit stays 0. With either gate set, a run that measured no index-form cell fails the gate
("no index-form cell was measured"): a gate over nothing never passes. A cell that fails more than one check is counted and listed once, with each
reason (`gateFailures` in the JSON holds one entry per failing cell). Exit: 0 OK, 1 error, 2 usage, 4 gate failed. The
postfilter form is gated like the other index forms, so on the default scopes `--include-postfilter` with
`--fail-on-underfill` exits 4. That is intended: the form exists to prove the gate can go red. A scope as large as
the table, or `--min-recall 0` alone, lets it pass, as long as every forced cell used HNSW in every plan.

Recall scoring: the exact scan for each shape must return min(k, rows in that shape) rows, which the loaded
fixture guarantees; fewer (rows the probe loaded are not visible) ends the run with exit 1 before anything is
scored, so an empty ground truth can never pass a gate. A returned row is a hit when it is in the exact top-k. When the exact answer is a full k rows, a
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

## Limits

- The probes assume the database's public schema is not writable by an untrusted user.
- The HNSW-plan check reads a separate `EXPLAIN` of each query, not the plan of the scored execution; a statistics
  change between the two could in principle plan them differently.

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
  a connect error, blank or unusable connection settings, a URI with both an authority host and a `host=`
  parameter): 43 cases. Each refused case asserts exit 2, that no client was made (for an output-path refusal,
  which comes after the client is constructed: that no connection was attempted), that no file was created or
  changed, and that the output carries no path or password. On the code before this change 32 of the first 42
  fail; the other 10 were already refused.
- Connection target, timeout, lost connection and gate counting: `test/connection-and-gate.test.mjs` refuses
  seven URIs that name no host or no database (exit 2, no client made, even with `PGHOST` and `PGDATABASE` set),
  checks that the client is created with a finite connect timeout, drops the connection mid-run with a stub
  client that emits `error` the way node-postgres does (exit 1, a sanitized error, the scratch schema named), and
  checks that a cell failing two gates is counted and listed once. Its 13 refusal rows include a repeated `host=`
  (the last one empty), a repeated `port=` or `sslmode=`, and URIs without a port, run with `PGPORT` set.
- Run safety: `test/run-safety.test.mjs` runs 12 argument rows (a `mongodb://` or `mongodb+srv://` URI in an
  option, and bad values in `--schema`, `--arms`, `--iterative`, `--rows`, `--ef`, `--min-recall`, `--noise`,
  `--json`), each asserting exit 2, no client made, and that the output does not carry the value. It checks that
  the client config carries the three timeouts and that the real driver sends `lock_timeout` and
  `statement_timeout` at startup. With the fake client, it checks that a lock timeout on `CREATE SCHEMA` fills the
  `--json` report, that a failure at the start of build two keeps build one's six cells, and that a `vector`
  type missing from the `search_path` stops the run before anything is created (exit 1).
- Preflight and close: `test/preflight-and-close.test.mjs` (28 tests) refuses a host or port given in both the
  authority and the query, a port outside 1-65535, query parameters that could override the timeouts
  (`statement_timeout`, `lock_timeout`, `query_timeout`, `options`, `sslrootcert`, `application_name`, `dbname`),
  and percent-encoded or empty parameter names, each with exit 2 and no client made. It checks, with the real
  driver and `PGHOST`, `PGPORT` and `PGDATABASE` set, that accepted URIs reach their own host, port and database,
  and checks the driver's effective startup settings for an accepted URI.
  It checks that a failed close exits 1 with the cells kept, that a client constructor failure claims no report
  file (a retry with the same `--json` works), that a shadowing `vector` type stops the run before `CREATE SCHEMA`,
  that `--m 40 --ef-construction 64` exits 2 with no client made, that an exact scan returning no rows exits 1
  instead of passing the gates, that a `CREATE SCHEMA` whose reply was lost is reported as unknown with the schema
  name, and that the fake shows no HNSW plan for a build whose HNSW index was not created. It also runs the live
  tests against a local server that accepts the socket and never answers: the server must see one connection per
  live case, and each live case must fail on the driver's connect timeout (`timeout expired`) within the
  10-second limit, so a live file that crashes before connecting does not pass (on the code before this change
  it hung).
- Docs round: `test/docs-round.test.mjs` (6 tests) pins that `--connection-file` with `PG_CONNECTION_FILE` is
  refused before either file is read (exit 2, no client, no path printed); that the live diagnostic names an
  unconfirmed scratch schema as inspection only; and, offline, the live shadow test's rule: any existing
  per-database search_path is refused before the first CREATE, the read matches with `starts_with`, the cleanup
  is RESET only with a null readback, and a failed reset is reported at once with the manual command.
- Code round: `test/code-round.test.mjs` (5 tests) checks that every type name in every statement of a full run is
  schema-qualified (column types, casts, the HNSW operator class); that pgvector 0.7 with an iterative mode is
  refused before any `CREATE`; that a client whose close never finishes still gets its report written (exit 1,
  `(CLOSE_TIMEOUT)`, the cells kept); and that a close failure is kept next to an earlier probe error or lost
  connection, in the text and the JSON.
- Membership, cleanup wording, FIFO, control characters: `test/recheck-membership-fifo-tabs.test.mjs` (13 tests)
  checks that the `vector` check asks `pg_catalog.pg_depend` for an extension-membership record (deptype `e`) and
  that a type that is not a member stops the run before `CREATE SCHEMA`; that every relation, function, operator
  (`OPERATOR(pg_catalog.=)`) and cast in that check, and in the schema-exists and extension reads before it, is
  qualified with `pg_catalog`, so only the candidate type name `vector` is looked up on the connection's
  `search_path` (with the fake, on the SQL text; on PostgreSQL, the live shadow case below shows that the probe's
  session never resolves a planted name); that an unconfirmed `CREATE SCHEMA` is named for inspection only, with no
  removal advice; that a FIFO as the connection file, by variable or by option, exits 2 at once instead of
  blocking (the CLI runs in a child process, killed after 10 s); and that a tab, carriage return or line feed in
  the URI is refused before parsing, from `PG_URI` and from a pg.env line. One test shows the hazard in the pinned
  driver: with `PGPORT` set, a tab inside the only port key leaves the port to `PGPORT`.
- Exact path and argv: `test/exact-path-and-argv.test.mjs` (13 tests) checks that the `search_path` read-back
  accepts `pg_catalog,public` exactly and refuses a leading or trailing U+00A0, a leading space, a space after the
  comma (`pg_catalog, public`), a U+00A0 before that spaced form, quoted names and a tab, each before any DDL; and that a connection string glued to an option name, to an
  unknown option or inside a short-option cluster exits 2 without printing it, and that an unknown option prints
  only `unknown option (see --help)`.
- Error text: `test/error-text.test.mjs` (7 tests) checks that an error with an empty message ends the run with
  exit 1 and "the run stopped on an error with no message (<code>)", never `gate: PASS`; that either gate fails a
  run with no index-form cell; and that a database or driver error whose message names a marker database prints
  only its code, on stdout and in the JSON, while the probe's own messages print in full.
- Session and outcome: `test/session-and-outcome.test.mjs` (14 tests) checks that the driver sends
  `-c search_path=pg_catalog,public` at connect beside the timeouts; that a vector extension outside `public`
  stops the run before `CREATE SCHEMA`; that every statement before the first DDL is a `SHOW` or fully
  `pg_catalog`-qualified (including `pg_catalog.current_setting`); that `SHOW lock_timeout`,
  `SHOW statement_timeout` and `SHOW search_path` run first and that a changed value of any of them refuses with
  exit 1 before any DDL (the same timeouts in other units pass); and that a `CREATE SCHEMA` ended by a
  FATAL, a PANIC, or an ERROR after which the connection is gone is an unknown outcome reported for inspection
  only, while an ERROR on a live connection is "not created".
- Live: the default run above exited 4 with 18 failing cells (6 forced/off, 3 planner/off, 9 postfilter),
  measured before a forced cell could fail on its HNSW plan count. The live test asserts that iterative off and postfilter
  under-fill a 20-row scope while relaxed_order fills it, across 2 builds, and that every forced cell used the
  HNSW index in every plan. It uses the CLI's client configuration (connect timeout, session timeouts, startup
  `search_path`) and connects inside its cleanup block.
- Live shadow case: another session creates a new shadow schema (`pgfrshadow_<time>_<random>`) holding a type
  named `vector`, a `current_setting(text)`, `=` operators for `(oid, oid)`, `(name, name)` and
  `("char", "char")`, and a `<=>` for two `public.vector` values. Every planted function records its call in a
  table there. That session puts the shadow first for every new session of the role in this database, and on its
  own session, where the qualified guard must return false. The role default is set with `ALTER ROLE CURRENT_USER IN DATABASE <current database> SET search_path`. The live shadow test refuses to run when the role already has a per-database search_path in that database ("this role already has a per-database search_path in this database; run the live test on a throwaway database"); it never changes or restores another value. It sets the role's search_path for that database only, resets it in its cleanup and checks that none is left; a failed reset is reported at once with the manual ALTER ROLE ... RESET command and fails the test. As a control, a plain new session of the role must call the planted
  `current_setting`, and the unqualified membership guard must return true there. The probe's own connection must
  still show `search_path` exactly `pg_catalog,public`, run normally, and call no planted function or operator (the
  recorded call count does not move). The shadow schema is left in place and named in a test diagnostic; nothing
  is dropped. It needs a role that may create a schema, a table, a domain, a function and an operator, and alter
  its own role (the owner of the throwaway database).
- Live session check: a `SET lock_timeout = 0` on the probe's connection after connect makes the probe stop
  before any DDL with "the connection's session settings differ from what the tool set at connect (lock_timeout)".
- Live temporary type: on the probe's own session, `CREATE TYPE pg_temp.text` is planted first; as a control an
  unqualified `text` must resolve to it, and the probe must still run and give its scratch table's `scope`
  column the type `pg_catalog.text`.
- Limits of the offline proof: the fake models plans and HNSW candidate sets coarsely (an HNSW plan needs an
  HNSW index the run created on that table, then follows the session settings, not a cost model; its
  non-iterative candidate cap is not applied to every query form), and the create-only check matches statement
  shapes, not which schema a write lands in. The live test is the authority on plans and recall.

## Tests

```
node --test test/*.test.mjs
```

That runs 180 tests (about 45 s: one of them waits out the 10-second connect timeout of each live case); the four live ones skip unless `PGFR_LIVE=1`. To run it against the throwaway database in pg.env:

```
PGFR_LIVE=1 PG_CONNECTION_FILE=./pg.env node --test test/*.test.mjs
```

With `PGFR_LIVE=1` a missing or double connection fails the live tests instead of skipping them.

## Cleanup

The probe only creates. Each run makes a new scratch schema (`pgfr_<time>_<random>`, refused if it already
exists) holding a base table plus one table copy per build, and the report names it. The report tells you to
remove the schema only when this run's `CREATE SCHEMA` succeeded (`schemaCreated: true` in the JSON). A run
refused because the schema already exists says it created no scratch schema, and that schema is not the probe's.
When the `CREATE SCHEMA` itself ended without a confirmed result (`schemaCreated: null` in the JSON): no reply, a
FATAL or PANIC that ended the session, or an error after which the connection no longer answers. In that case,
whether this run created the schema is unknown. The report gives the attempted name for inspection only
and recommends no removal: a schema of that name existing does not show that this run created it (another session
may have taken the name, and the server's refusal may be the reply that was lost). Confirm ownership
independently before removing anything. Only an ERROR that PostgreSQL returned on a connection that still answers
the next catalog read counts as a refusal, meaning nothing was created. The probe never removes anything. The live test names the scratch schema it created in a test
diagnostic. The simplest cleanup is to run against a throwaway container and stop it. On a shared database, have
its owner remove a scratch schema this run confirmed creating (`schemaCreated: true`) with their usual admin
tooling.
