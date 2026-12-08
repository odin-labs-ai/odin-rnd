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
| `pgvector` | PostgreSQL + pgvector | an HNSW-forced, id-filtered nearest-neighbour query. pgvector updates the index inside the writing transaction, so this is the "searchable on commit" baseline |
| `simulated` | in memory, fake clock | shows the report shape; never a measurement |

## First step

```
cd tools/search-settle-meter && pnpm install --frozen-lockfile
node bin/search-settle-meter.mjs --target simulated --sim-lag-ms 400 --n 20     # no database needed
```

Against a store you own. Point the meter at a throwaway store, not at production. For example, run Atlas
Local in a container on loopback:

```
echo 'ATLAS_URI=mongodb://127.0.0.1:27017/?directConnection=true' > conn.env    # add <user>:<password>@ if the container has auth
ATLAS_CONNECTION_FILE=./conn.env node bin/search-settle-meter.mjs --target atlas --n 50
echo 'PG_URI=postgresql://<user>:<password>@127.0.0.1:5432/db' > pg.env && chmod 600 pg.env   # a THROWAWAY database with pgvector
PG_CONNECTION_FILE=./pg.env     node bin/search-settle-meter.mjs --target pgvector --n 50
```

This folder's `.gitignore` keeps `*.env` files out of git, so a connection file written here is not committed by
accident.

A connection string is never accepted on the command line, because argv is visible to every local process and
ends up in shell history. The CLI exits 2 if it sees one. Use `ATLAS_URI` / `PG_URI`, a KEY=VALUE file named by
`ATLAS_CONNECTION_FILE` / `PG_CONNECTION_FILE`, or `--connection-file`. Reports print only scheme and host.

Options: `--n` probes (50), `--poll-ms` (25), `--give-up-ms` per probe (120000), `--dims` (64), `--seed`,
`--json FILE` (every sample), `--expect-max-ms MS` (gate). Exit: 0 OK, 1 a probe never became searchable or an
error, 2 usage, 3 p95 over `--expect-max-ms`.

## Reading the report

- **visible on the first search after the write: X of N**: the headline. N of N means the store is searchable on
  commit. 0 of N means every write-then-search races the index.
- **write -> searchable lag p50/p95/p99/max**: from write acknowledged to the first search that returns the
  document. Each value includes that search's own round trip; its resolution is the poll interval plus one round trip.
- **suggested settle**: 2 x p99, rounded up to the poll interval. This is a rule of thumb for one host at one
  load level, not a guarantee. Re-measure on the host that serves your users.
- **index create -> queryable**: paid once per index build. It is reported separately and not mixed into the per-write lag.
- A probe that never becomes searchable within `--give-up-ms` counts as a **timeout** and the run is INCOMPLETE.
  It is never silently dropped.

## Measured (2026-12-07, one laptop, Docker, loopback, no other load)

| Store | Command | n | First search | Lag p50 / p95 / max | Suggested settle |
|---|---|---|---|---|---|
| Atlas Local 9.0.8 (`mongodb/mongodb-atlas-local@sha256:3e9c43ab…`) | `--target atlas --n 50` | 50 | 0 of 50 | 903 / 1018 / 1033 ms | 2075 ms |
| PostgreSQL 17.12 + pgvector 0.8.7 (`pgvector/pgvector@sha256:b513c485…`) | `--target pgvector --n 50` | 50 | 50 of 50 | 2 / 3 / 5 ms (round-trip only) | 25 ms (one poll) |

These are one run each on one host. They are indicative, not a benchmark. Atlas cloud tiers can differ, so measure yours.

## Known-red proof

- Unit tests (no database): a simulated store slower than `--expect-max-ms` exits 3, and a write that never becomes
  searchable is reported as a timeout with exit 1, not dropped.
- Live, against Atlas Local: `--target atlas --n 10 --expect-max-ms 500` gives
  `verdict: OVER-EXPECTATION: p95 1009 ms > --expect-max-ms 500`, exit 3.
- The live Atlas test asserts that at least one probe is **not** visible on its first search. If a store ever reads
  N of N there, either it became synchronous or the probe stopped going through the search index, and the
  tool's premise needs re-checking.

## Tests

```
node --test test/*.test.mjs                       # 12 tests; the 2 live ones skip without a store
SETTLE_LIVE=1 ATLAS_CONNECTION_FILE=... PG_CONNECTION_FILE=... node --test test/*.test.mjs
```

## Cleanup

The meter only creates. Each run writes into a new, uniquely named scratch database (Atlas) or scratch schema
(pgvector), and the report names it (`scratch left in place: ...`). The meter never removes anything. The
simplest cleanup is to run against a throwaway container and stop it when you are done. On a shared store,
have the store's owner remove the named scratch database or schema with their usual admin tooling.
