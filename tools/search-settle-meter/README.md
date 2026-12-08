# search-settle-meter

How long after a write does the store's **search path** return the document? Some search indexes are
updated asynchronously from the primary store, so a document you just wrote can be missing from search for a
while even though a primary-key read finds it at once. An app (or an agent's verify step) that writes and
then searches straight away sees an empty or stale answer. This tool measures that lag on your own store and
suggests a settle time for a test or verify step to wait or poll for. A pause in the test does not fix the app:
an app that must find a fresh write should not answer from the search index alone (see pattern 2 of
`tools/skills/verify-before-done-search/SKILL.md`).

Adapters:

| `--target` | Store | What a probe runs |
|---|---|---|
| `atlas` | MongoDB Atlas, or Atlas Local in a container | `$vectorSearch` with `exact: true`, filtered on the probe id (goes through the search index, not the primary) |
| `pgvector` | PostgreSQL + pgvector | an id-filtered nearest-neighbour query on a table with one HNSW index, with planner settings that favour that index. The plan is not checked, so a hit shows the query returned the row, not which plan served it: this is a lag meter, not an index tester. pgvector documents that it maintains its indexes inside the writing transaction; this target is the baseline to compare an asynchronous store against. Needs the `vector` extension already installed (see below) |
| `simulated` | in memory, fake clock | shows the report shape; never a measurement |

## First step

```
cd tools/search-settle-meter && pnpm install --frozen-lockfile
node bin/search-settle-meter.mjs --target simulated --sim-lag-ms 400 --n 20     # no database needed
```

Against a store you own. Point the meter at a throwaway store, not at production. Create each connection file
private first, then type the connection string into it with an editor, so the secret never appears in a shell
command or in shell history. For example, Atlas Local in a container on loopback:

```
umask 077 && : > conn.env
```

Open `conn.env` in an editor and add one line `ATLAS_URI=mongodb://127.0.0.1:27017/?directConnection=true`
(with `<user>:<password>@` after `mongodb://` if the container has auth). Then:

```
ATLAS_CONNECTION_FILE=./conn.env node bin/search-settle-meter.mjs --target atlas --n 50
```

For pgvector, use a THROWAWAY database in which the `vector` extension is already installed. The meter checks for
it and stops with exit 1 and a clear message when it is missing; it never installs it, because an extension is
database-wide and outside the scratch schema the meter creates. On a throwaway database you own, run
`CREATE EXTENSION vector;` once yourself.

```
umask 077 && : > pg.env
```

Open `pg.env` in an editor and add one line `PG_URI=postgresql://<user>:<password>@localhost/db`. Then:

```
PG_CONNECTION_FILE=./pg.env node bin/search-settle-meter.mjs --target pgvector --n 50
```

`umask 077` stays in effect for the rest of that shell session, and `: >` creates the file empty and readable by
you only. If the file already exists, delete it first: emptying an existing file keeps its old permissions.

This folder's `.gitignore` keeps `*.env` files out of git, so a connection file written here is not committed by
accident.

A connection string is never accepted on the command line, because argv is visible to every local process and
ends up in shell history. The CLI exits 2 if it sees one. Use `ATLAS_URI` / `PG_URI`, a KEY=VALUE file named by
`ATLAS_CONNECTION_FILE` / `PG_CONNECTION_FILE`, or `--connection-file`, and set exactly one source per target:
when `ATLAS_URI` / `PG_URI` is set together with a connection file (the variable or the flag), the CLI exits 2
with `two connection sources (...); unset one` before connecting. Reports print only scheme and host. A setting
that does not start with a scheme the target supports (`mongodb://` or `mongodb+srv://` for `atlas`,
`postgresql://` or `postgres://` for `pgvector`) makes the CLI exit 2 with a fixed message that never repeats
the value.

Options: `--target atlas|pgvector|simulated` (required), `--n` probes (50), `--poll-ms` (25), `--give-up-ms` per
probe (120000), `--dims` (64), `--seed` (1), `--connection-file FILE`, `--json FILE` (every sample),
`--expect-max-ms MS` (gate), `--sim-lag-ms MS` (simulated target only: the lag of every write, default 0).
`--give-up-ms` bounds each search and each poll sleep by the time left for that probe: a hit after it, or a
search still running when it runs out, is a timeout. The meter then waits up to 10 s for that search to finish
before the next write, and stops the run with exit 1 only if it is still running. Exit: 0 OK, 1 a probe was not
returned by a search within `--give-up-ms` or an error, 2 usage or connection configuration, 3 p95 over
`--expect-max-ms`.

## Reading the report

- **visible on the first search after the write: X of N**: the headline, a measurement. It reads as
  observed: X of N writes were found by the first search. A miss means the search path had not returned that
  write yet. A hit does not show the store is searchable at commit: an index that updates after the write can
  still catch up before the first search runs, so N of N is compatible with an asynchronous index. 0 of N means
  no write in the run was returned by the first search after it.
- **write -> searchable lag p50/p95/p99/max**: from write acknowledged to the first search that returns the
  document within `--give-up-ms`. Each value includes that search's own round trip; its resolution is the poll
  interval plus one round trip. On `atlas` the write must be acknowledged by the server: an unacknowledged write
  concern (`w=0`) is refused at setup and every insert result is checked before the timer starts.
- **suggested settle**: 2 x p99, rounded up to the poll interval. This is a rule of thumb for one host at one
  load level, not a guarantee. Re-measure on the host that serves your users.
- **index create -> queryable**: paid once per index build. It is reported separately and not mixed into the per-write lag.
- A probe that never becomes searchable within `--give-up-ms` counts as a **timeout** and the run is INCOMPLETE.
  It is never silently dropped.

## Measured (2026-12-07, one laptop, Docker, loopback, no other load)

| Store | Command | n | First search | Lag p50 / p95 / max | Suggested settle |
|---|---|---|---|---|---|
| Atlas Local 9.0.8 (`mongodb/mongodb-atlas-local@sha256:3e9c43ab…`) | `--target atlas --n 50` | 50 | 0 of 50 | 903 / 1018 / 1033 ms | 2075 ms |
| PostgreSQL 17.12 + pgvector 0.8.7 (`pgvector/pgvector@sha256:b513c485…`) | `--target pgvector --n 50` | 50 | 50 of 50 | 2 / 3 / 5 ms (the first search's round trip) | 25 ms (one poll) |

These are one run each on one host. They are indicative, not a benchmark. Atlas cloud tiers can differ, so measure yours.
The first-search column is an observation (see "Reading the report"), not proof of visibility at commit. The
pgvector run was taken with a version of the meter that installed the `vector` extension itself; the current
meter needs it installed first.

## Known-red proof

- Unit tests (no database; the two drivers are replaced by in-process fakes): a simulated store slower than
  `--expect-max-ms` exits 3; a write that never becomes searchable is reported as a timeout with exit 1, not
  dropped; a hit after the give-up deadline (lag 20 ms, poll 25 ms, give-up 10 ms) exits 1; a slow search cut off
  at the deadline is a timeout and the run goes on; a search that never returns stops the run; a URI variable plus a connection file exits 2; a
  pgvector database without the extension exits 1 having created nothing; `w=0` or an unacknowledged insert on
  `atlas` is refused; a malformed connection setting is never echoed; a scratch name the store refused is never
  reported as scratch to remove.
- Live, against Atlas Local: `--target atlas --n 10 --expect-max-ms 500` gives
  `verdict: OVER-EXPECTATION: p95 1009 ms > --expect-max-ms 500`, exit 3.
- The live tests assert that every probe is returned by the store's search path within the give-up window, and
  record (never assert) the observed first-search count, because a healthy asynchronous index can read N of N.
  With `SETTLE_LIVE=1`, a target is skipped only when nothing is configured for it; a configured target whose
  connection does not resolve fails its test.

## Tests

```
node --test test/*.test.mjs                       # 21 tests; the 2 live ones skip without SETTLE_LIVE=1 and a configured store
SETTLE_LIVE=1 ATLAS_CONNECTION_FILE=... PG_CONNECTION_FILE=... node --test test/*.test.mjs
```

## Cleanup

The meter only creates, and only inside its scratch object: it never installs an extension. Each run writes into
a new, uniquely named scratch database (Atlas) or scratch schema (pgvector), and the report names it
(`scratch left in place: ...`) only when this run created it. A name the store refused (an Atlas database that
already holds collections, a pgvector schema that already exists) is never listed. The meter never removes
anything. The simplest cleanup is to run against a throwaway container and stop it when you are done. On a
shared store, have the store's owner remove the named scratch database or schema with their usual admin tooling.
