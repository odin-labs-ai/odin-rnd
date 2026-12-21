# search-settle-meter

How long after a write does the store's **search path** return the document? Some search indexes are
updated asynchronously from the primary store, so a document you just wrote can be missing from search for a
while even though a primary-key read finds it at once. An app (or an agent's verify step) that writes and
then searches straight away sees an empty or stale answer. This tool measures that lag on your own store and
suggests a settle time for a test or verify step to wait or poll for. A pause in the test does not fix the app:
an app that must find a fresh write should not answer from the search index alone.

Adapters:

| `--target` | Store | What a probe runs |
|---|---|---|
| `atlas` | MongoDB Atlas, or Atlas Local in a container | `$vectorSearch` with `exact: true`, filtered on the probe id (goes through the search index, not the primary) |
| `pgvector` | PostgreSQL + pgvector | an id-filtered nearest-neighbour query on a table with one HNSW index, with planner settings that favour that index. The settings are made once during setup, for the session of the run's own connection, so each probe times the `SELECT` alone. The plan is not checked, so a hit shows the query returned the row, not which plan served it: this is a lag meter, not an index tester. pgvector documents that it maintains its indexes inside the writing transaction; this target is the baseline to compare an asynchronous store against. HNSW is approximate: iterative scan (pgvector 0.8 and later) lets the scan go on past rows the id filter drops, but it guarantees nothing, so on this target a missed id can also be a recall miss, not only lag. Needs the `vector` extension already installed, with its type resolving on the connection's `search_path` (see below) |
| `elasticsearch` | Elasticsearch 8.4 or later (9.x included; `--dims` above 2048 needs 8.11 or later), per the versioned docs (not run against each version), over its REST API | the `knn` search option (k 1, `num_candidates` 10) with a `term` filter on the probe id, on a `dense_vector` field mapped with `index: true`, `similarity: cosine` and `index_options` `type: hnsw`, `m: 16`, `ef_construction: 100` (pinned, because the default type varies by version and licence; `m` and `ef_construction` are their documented defaults, sent because the 8.x docs mark both required when `index_options` is given). A hit means the document was in a refreshed segment; writes carry no refresh parameter (see "Elasticsearch and OpenSearch" below) |
| `opensearch` | OpenSearch 2.x / 3.x, over its REST API | a `knn` query (k 1) with a `term` filter on the probe id, on a `knn_vector` field in an index created with `index.knn: true`, method `hnsw`, engine `lucene`, space type `cosinesimil`. Same refresh semantics as `elasticsearch` |
| `simulated` | in memory, fake clock | shows the report shape; never a measurement |

## First step

The second command runs the simulated store, so it needs no database:

```
cd tools/search-settle-meter && pnpm install --frozen-lockfile
node bin/search-settle-meter.mjs --target simulated --sim-lag-ms 400 --n 20
```

Against a store you own. Point the meter at a throwaway store, not at production. Create each connection file
private first, then type the connection string into it with an editor, so the secret never appears in a shell
command or in shell history. Each create line below runs in the tool folder, where the first block left the shell
(stay there). `test -f bin/search-settle-meter.mjs` only checks that the current folder contains a file with that
name: in a folder without it the line exits 1 without any message and creates nothing, and another project that
holds a copy of the script would pass the check. So before entering credentials, also check that `pwd` shows the
`tools/search-settle-meter` folder of this clone, whose `.gitignore` keeps `*.env` out of git. Each line prints
`created conn.env` or `created pg.env` only after the exclusive create succeeded; silence is not success. Going back
to the root of the clone means running the first block's `cd tools/search-settle-meter && pnpm install
--frozen-lockfile` again from there, then the create line. For example, Atlas Local in a container on loopback:

```
test -f bin/search-settle-meter.mjs && node -e "require('fs').closeSync(require('fs').openSync('conn.env', 'wx', 0o600)); console.log('created conn.env')"
```

`wx` creates `conn.env` owner-only and refuses any path that already exists, a FIFO included, with an EEXIST error
and nothing changed, so rerunning it never empties a file you already filled. Enter credentials ONLY when this line
printed `created conn.env` and `pwd` shows this clone's tool folder. If it failed, enter nothing. Only when the error
is Node's own message for the create, `Error: EEXIST: file already exists, open 'conn.env'` (it names conn.env), and
`pwd` shows the tool folder, is an existing conn.env in the way: it keeps its own owner, type and permissions, which
may expose a password typed into it, so rename it to a name that still ends in .env, such as
`mv conn.env conn-old.env` (the folder's .gitignore ignores `*.env`; a name like conn.env.old or conn.env.bak is NOT
ignored and could be committed with the password in it), then go back to the root of the clone and run the line
again. An EEXIST from pnpm install, or any other failure (the cd, the install, the test -f folder check, or anything
else), is not about conn.env: change nothing, rename nothing; go back to the root of the clone, fix the cause and run
the line again. Reusing an existing file is not supported. After the line printed `created conn.env`, open
`conn.env` in an editor and add one line `ATLAS_URI=mongodb://127.0.0.1:27017/?directConnection=true`
(with `<user>:<password>@` after `mongodb://` if the container has auth). Then:

```
ATLAS_CONNECTION_FILE=./conn.env node bin/search-settle-meter.mjs --target atlas --n 50
```

For pgvector, use a THROWAWAY database in which the `vector` extension is already installed, in schema `public`
(a precondition). The meter checks for it and stops with exit 1 and a clear message when it is missing, or when it
is installed in another schema (`the vector extension is not installed in schema public; the tool connects with
search_path pg_catalog, public and requires it there. Nothing was created.`); it never installs it, because an
extension is database-wide and outside the scratch schema the meter creates. On a throwaway database you own, run
`CREATE EXTENSION vector;` once yourself (it goes into `public` by default).

The meter's session starts with `search_path` set to `pg_catalog,public` as a startup parameter
(`options: '-c search_path=pg_catalog,public'`, next to the timeouts), so it overrides a role or database default
and `pg_catalog` resolves first for every operator and function: the `<=>` and `=` that the search names
unqualified resolve in `pg_catalog` or `public` (PostgreSQL never looks up functions or operators in the session's
temporary schema). Type names are different: when the session has a temporary schema, PostgreSQL searches it first
for types too, so the meter names every type and operator class in its DDL and queries with its schema
(`pg_catalog.int4`, `public.vector`, `public.vector_cosine_ops`, `$2::public.vector`), as `tools/pgvector-filter-recall`
does; the membership guard below also refuses the run unless the `vector` that resolves on the path is the
`vector` extension's own type. Right after connect and
before any other statement or DDL, the meter reads `SHOW lock_timeout`, `SHOW statement_timeout` and
`SHOW search_path` on its own session and stops with exit 1 if any differs from what it set (a pooler that dropped
the startup options, an init script or a `SET` by someone else). The check covers the backend that answers it, so
use a direct or session-mode connection (see Limits). The timeouts are compared as durations (`30s` and `30000ms` are the same); the
search path must be exactly the string PostgreSQL echoes for that startup value, `pg_catalog,public` (no space),
with no trimming, splitting or unquoting (a leading space or U+00A0, a space after the comma or quoted names are
refused): `the connection's session settings differ from what the tool set at connect
(<names>); refusing before any DDL. Nothing was created.`

The probes assume the database's public schema is not writable by an untrusted user.

The meter names the type unqualified, so before creating any scratch it
also checks that the `vector` type resolving on the connection's `search_path` is a member of the `vector`
extension (a `pg_depend` extension-membership row for its OID), and stops with exit 1 otherwise: an extension
installed into a schema outside the path, or a same-named type in an earlier schema. Only the candidate name
`'vector'` is looked up on the path; every catalog relation, function, operator (`OPERATOR(pg_catalog.=)`) and cast
in that check is qualified with `pg_catalog`, so a schema placed ahead of `pg_catalog` cannot fake the answer. The
SQL is the same, word for word, as in `tools/pgvector-filter-recall`. The catalog read before it (the extension's
version and schema) and the server-version read after the index build (`pg_catalog.current_setting`) are qualified
the same way, and the extension version is taken from that one read, never re-read unqualified.

```
test -f bin/search-settle-meter.mjs && node -e "require('fs').closeSync(require('fs').openSync('pg.env', 'wx', 0o600)); console.log('created pg.env')"
```

`wx` creates `pg.env` owner-only and refuses any path that already exists, a FIFO included, with an EEXIST error
and nothing changed. Enter credentials ONLY when this line printed `created pg.env` and `pwd` shows this clone's tool
folder. If it failed, enter nothing. Only when the error is Node's own message for the create,
`Error: EEXIST: file already exists, open 'pg.env'` (it names pg.env), and `pwd` shows the tool folder, is an
existing pg.env in the way: it keeps its own owner, type and permissions, which may expose a password typed into it,
so rename it to a name that still ends in .env, such as `mv pg.env pg-old.env` (the folder's .gitignore ignores
`*.env`; a name like pg.env.old or pg.env.bak is NOT ignored and could be committed with the password in it), then
go back to the root of the clone and run the line again. An EEXIST from pnpm install, or any other failure (the cd,
the install, the test -f folder check, or anything else), is not about pg.env: change nothing, rename nothing; go
back to the root of the clone, fix the cause and run the line again. Reusing an existing file is not supported.
After the line printed `created pg.env`, open `pg.env` in an editor and add one line `PG_URI=postgresql://<user>:<password>@localhost:5432/db` (with the port your scratch server listens on). Then:

```
PG_CONNECTION_FILE=./pg.env node bin/search-settle-meter.mjs --target pgvector --n 50
```

For Elasticsearch or OpenSearch, create `es.env` or `os.env` the same way (the same create line with the file name
changed, the same rules for an EEXIST), then add one line, `ES_URI=http://<user>:<password>@127.0.0.1:9200` or
`OS_URI=http://<user>:<password>@127.0.0.1:9200` (percent-encode a `/`, `?`, `#`, `@` or `%` in the password). Then:

```
ES_CONNECTION_FILE=./es.env node bin/search-settle-meter.mjs --target elasticsearch --n 50
OS_CONNECTION_FILE=./os.env node bin/search-settle-meter.mjs --target opensearch --n 50
```

This folder's `.gitignore` keeps `*.env` files out of git, so a connection file written here is not committed by
accident.

## Elasticsearch and OpenSearch

Both targets talk to the server's REST API with Node's built-in `fetch`; no client library is installed.

- **What is measured.** Each write is one index request (`PUT <index>/_doc/<id>?op_type=create`) with NO `refresh`
  parameter: never `refresh=true` or `refresh=wait_for`, and the meter never calls `_refresh`. A document becomes
  searchable only when the index refreshes on its own, so the lag is the store's natural refresh lag plus the
  search's round trip. The scratch index is created without a `refresh_interval` of its own, so the server's default
  applies (both engines document `1s`). Setup reads the effective `index.refresh_interval` and
  `index.search.idle.after` back (`_settings?include_defaults=true`) into the report (`details`) and prints them:
  `index refresh: refresh_interval 1s (default), search.idle.after 30s (default); writes carry no refresh parameter`.
  Both engines document that while `refresh_interval` is not set explicitly, a shard that has seen no search for
  `search.idle.after` stops refreshing in the background until the next search, which then waits for a refresh. The
  meter searches every `--poll-ms`, so its own shard is not idle during a run, but an application that writes to an
  index nobody searched for a while can see a different first-search delay.
- **The search path.** A probe is a kNN `_search` filtered on the probe id, never a get by id (a get reads the
  document without waiting for a refresh, so it would not measure the search path). A hit counts only when the
  returned document's own `probe` field is the id searched for. A search that reports a failed shard or a timeout
  stops the run (exit 1), because its miss would not mean "not yet searchable".
- **Scratch.** Each run creates a new index named `settle_meter_<time>_<random>`, with one primary shard and no
  replica, so it reaches health `yellow` (the readiness wait) on a single node. Index create -> queryable is timed
  from the create to that health. The create is exclusive: the server refuses a name that exists
  (`resource_already_exists_exception`), and the run then stops with exit 1 having claimed nothing.
- **Teardown removes the scratch index**, unlike `atlas` and `pgvector`: one `DELETE` of the exact name this run
  confirmed creating (the name holds no wildcard or comma), never any other index. A create that ended without a
  confirmed result (a lost reply, a timeout, a 5xx) is named `scratch NOT confirmed (inspect it, ...)` and never
  deleted. A delete that fails or is not acknowledged is a failed teardown: the run is ERROR, exit 1, and the report
  names the index as `scratch left in place (remove it when done)`. A delete answered `404
  index_not_found_exception` means the index was already gone, removed by something other than this run: the run is
  still ERROR, exit 1 (the measured index vanished during the run), and the report says `scratch already gone at
  teardown (...)`, never "left in place", so it never points anyone at an index that may since carry the same name
  and is not this run's. A run that fails after the create (health, a
  write, a search) still removes it. A run cut off at the 11-minute setup deadline while the create was in flight
  does not.
- **Connection.** `ES_URI` / `OS_URI`, or a KEY=VALUE file named by `ES_CONNECTION_FILE` / `OS_CONNECTION_FILE` or
  `--connection-file`, with the same one-source rules as the other targets. The URI must be
  `http(s)://[user:password@]host[:port]` with at most a trailing `/`: a path, a query or a fragment (even an empty
  `?` or `#`), a space or control character, a user or password that does not percent-decode, a `:` in the user
  name, port 0 or a port that Node's `fetch` refuses to connect to (the fetch standard's "bad port" list, for example
  6000 or 10080), or another scheme is refused with exit 2 and fixed text that names the setting, never its value,
  before any report file is touched. Basic auth
  is the only scheme: the user and password are taken out of the URI and sent as an `Authorization` header; they
  never appear in a request URL, and redirects are refused, so the header is never sent to another origin. An
  `http://` or `https://` URI anywhere on the command line is refused like the other schemes. Over `http://` the
  basic header (the password, base64-encoded, not encrypted) is readable by anyone on the network path: use
  `http://` with a user and password only for a server on the loopback address (`127.0.0.1`), and `https://` for any
  other host. The meter does not enforce this.
- **TLS.** `https` needs a server certificate that Node trusts and that names the host in the URI: one from a
  public CA, or a private CA named by the `NODE_EXTRA_CA_CERTS` environment variable (a PEM file; Node reads it at
  start-up). There is no option to switch verification off. The Elasticsearch container image turns security and
  HTTPS on by default with a CA of its own: its documentation has you copy `config/certs/http_ca.crt` out of the
  container, which is the file to name in `NODE_EXTRA_CA_CERTS`. The OpenSearch image's demo security configuration
  serves HTTPS with self-signed demo certificates, which Node does not trust unless their CA is named the same way
  and the certificate names the host you connect to.
- **Server check.** Setup reads the root endpoint first and refuses `--target elasticsearch` against a server that
  names another distribution (OpenSearch names `opensearch`) and `--target opensearch` against one that does not,
  before anything is created.
- **Limits of `--dims`.** At most 4096 for `elasticsearch` (the documented `dense_vector` `dims` limit) and 16000 for
  `opensearch` (the documented `knn_vector` range and the Lucene HNSW figure); the doc URLs are in
  `src/adapters/es-family.mjs`.
- Every request carries a client-side deadline (30 s for setup steps and writes, `--give-up-ms` + 70 s for a search,
  8 s for the delete). An HTTP error is reported by status and the server's `error.type` token only (for example
  `elasticsearch setup failed (HTTP 401 security_exception)`), a transport error by class and code; the server's
  reason text is never printed. That includes the health wait: a refused `_cluster/health` (for example `HTTP 403
  security_exception` for a user without the cluster monitor privilege) is reported as that refusal, and only an
  answer with `timed_out: true` as `did not reach yellow health within 30 s`. A search answered with an HTTP error
  (a `400` for a query shape the server does not accept, a `403`, a `5xx`) stops the run with that error at once; it
  is never counted as "not yet searchable". The server version, `refresh_interval` and `search.idle.after` are
  printed only when they are plain values (letters, digits, `.`, `-`, `_`, at most 40 characters); anything else is
  reported as `not a plain value (...)`, so a wrong endpoint or a proxy cannot put control characters or a forged
  line into the receipt.
- **Licences, for whoever runs the server.** The meter only speaks HTTP to a server you run; it ships no server code.
  Elasticsearch's default distribution (the official container images) is under the Elastic License 2.0, and its
  source is available under a choice of the Elastic License 2.0, SSPL or AGPLv3. OpenSearch, source and images, is
  under the Apache License 2.0.

A connection string is never accepted on the command line, because argv is visible to every local process and
ends up in shell history. The CLI exits 2 if it sees one: a `postgres://`, `postgresql://`, `mongodb://`,
`mongodb+srv://`, `http://` or `https://` scheme anywhere in an argument, also pasted onto an option name, without printing it. Use `ATLAS_URI` / `PG_URI` / `ES_URI` / `OS_URI`, a KEY=VALUE file named by
`ATLAS_CONNECTION_FILE` / `PG_CONNECTION_FILE` / `ES_CONNECTION_FILE` / `OS_CONNECTION_FILE`, or `--connection-file`, and set exactly one source per target:
when `ATLAS_URI` / `PG_URI` is set together with a connection file (the variable or the flag), the CLI exits 2
with `two connection sources (...); unset one` before connecting. Two connection FILES are two sources too: when
`--connection-file` and the target's `ATLAS_CONNECTION_FILE` / `PG_CONNECTION_FILE` are both set, the CLI exits 2
with `two connection sources (--connection-file and env PG_CONNECTION_FILE); unset one` before either file is
read. A setting that is given but cannot be used is
refused with exit 2 and never replaced by another source: an empty `--connection-file`, an `ATLAS_URI` / `PG_URI` /
`ATLAS_CONNECTION_FILE` / `PG_CONNECTION_FILE` that is set but empty (`PG_URI is set but empty; unset it or give it
a value`), a connection file that cannot be read (`could not read the file named by PG_CONNECTION_FILE`, never the
path, in case a URI was put there by mistake), a connection file that is not a regular file (a named pipe is opened
non-blocking and refused at once, never waited on), a file without a `PG_URI=` / `ATLAS_URI=` line with a value, a
URI that does not start with a scheme the target supports (`mongodb://` or `mongodb+srv://` for `atlas`,
`postgresql://` or `postgres://` for `pgvector`), and a URI that names no host. For `pgvector` the URI must name a
host, a port and a database, as the `pg` driver reads them, so the driver never takes one from `PGHOST` /
`PGPORT` / `PGDATABASE` (a bare `postgresql://`, a URI without a port). The host and the port each appear once
across the authority and the query (a `host=` or `port=` parameter next to a host or port after `@` is refused,
because the parameter would silently win), no query parameter appears twice, the port is a whole decimal from 1
to 65535, and the only query parameters allowed are `host`, `port` and `sslmode`: any other (`options=`,
`statement_timeout=`, `sslrootcert=`, `dbname=` ...) is refused, because the driver lets connection-string settings
override the client's own. Parameter names are checked exactly as written: an encoded name such as `p%6Frt`, or an
empty one, is refused, because the driver re-encodes a URI holding a space or a malformed `%` escape and would then
not read that name as `port` (it would take `PGPORT` instead). A tab, carriage return or line feed anywhere in the
URI is refused before it is parsed (`the PG_URI from ... contains a tab, carriage return or line feed; remove it`):
URL parsing strips them, but the driver re-encodes the original string and keeps them inside a name, so
`por<TAB>t=` would not be `port` for it. A URI that does not parse is refused too. These `pgvector` rules and their messages
(`the PG_URI from env PG_URI must name a host, a port and a database (postgresql://user:password@host:port/db),
each once`, and `... carries a query parameter other than host, port or sslmode; remove it`) are the same as in
`tools/pgvector-filter-recall`, so one `pg.env` is accepted by both tools or refused by both with the same text.
Every one of these messages is fixed text naming the setting, never its value. The driver's client is then
constructed (it parses the string; nothing connects) before the `--json` file is claimed, so a string the driver
itself rejects, such as `mongodb://localhost:bad/`, exits 2 with `atlas connection-string parse failed (...)` and
leaves an existing report untouched.

Reports print only the scheme and a kind label, never the host: the driver decides which host it connects to
(`pg`, for one, honours a `host=` query parameter over the host after `@`), so a host parsed by the meter could name
the wrong server. A driver error (a refused connection, a failed login) is reported by its class and code only,
for example `pgvector setup failed (ENOENT)`, because the driver's own message can quote the host, the user, the
database or a socket path from the connection string. The same holds for any error that stops a run and is not one
of the meter's own messages (an adapter that passes on an unwrapped error, an unexpected exception): it is reported
as `<adapter> run failed (<class> <code>)`. An error with no message is reported as `the run stopped on an error
with no message (<code>)`, so it can never read as a run without an error (OK, exit 0).

Options: `--target atlas|pgvector|elasticsearch|opensearch|simulated` (required), `--n` probes (50), `--poll-ms` (25),
`--give-up-ms` per probe (120000), `--dims` (64; at most 2000 for `pgvector`, the most an HNSW index on the `vector`
type takes, at most 8192 for `atlas`, the most Atlas Vector Search documents for `numDimensions`, at most 4096 for
`elasticsearch` and 16000 for `opensearch`, their documented limits; a larger value is refused with
exit 2 before the `--json` file is touched), `--seed` (1), `--connection-file FILE`, `--json FILE` (every sample), `--overwrite`
(let `--json` replace an existing file), `--expect-max-ms MS` (gate), `--sim-lag-ms MS` (simulated target only: the
lag of every write, default 0).

The command line is parsed strictly, before any file or database work, and anything doubtful is refused with
exit 2: an unknown option or a typo (`-dry-run`; the message is the constant `unknown option (see --help)` and
never repeats the token), a positional argument, an option given twice, an empty value, a
value that looks like an option (`--json --help` does not write a file named `--help`), and a number that is blank
or not written in plain digits (`--expect-max-ms ""` is refused, never read as 0). `--n` and `--dims` are positive
integers, `--seed` a non-negative integer. `--poll-ms` and `--give-up-ms` are at most 2147483647, the largest
delay a Node timer takes (above it Node fires after 1 ms). `--help` prints the pointer to this README and exits 0
only when every other value given with it passes these checks (`--help --n=invalid` exits 2). With an explicit
`--target`, those checks include the target's own: `--help --target atlas --dims 8193` and
`--help --target atlas --sim-lag-ms 1` exit 2.

`--json FILE` is created before the run starts, exclusively: an existing file is refused with exit 2 unless you
pass `--overwrite`. A report file that is the run's connection file (the same path, through a symlink, or a hard
link) is always refused, even with `--overwrite`. With `--overwrite` the file is opened without truncating it and
without blocking (a named pipe with no reader is refused at once), it must be a regular file, and the opened file's
device and inode are compared with each connection file, including the device and inode of the connection file the
run actually read (taken from the descriptor it was read through, so a pathname replaced in between cannot hide
it); only then is it truncated. A path such as `linkdir/../conn.env` (where `linkdir` is a symlink to a
directory), or a hard link to the connection file that was read, cannot empty it.

`--give-up-ms` bounds each search and each poll sleep by the time left for that probe: a hit after it, or a
search still running when it runs out, is a timeout. The clock keeps fractional milliseconds through that
comparison (the text report rounds to 0.1 ms only when it prints). After a poll sleep that woke past the
deadline no further search is started (one exactly at the deadline still runs). For a search still running at the
deadline, the meter then waits up to 10 s for it to finish before the next write; it stops the run with exit 1 if
the search is still running then, or if it ends in an error (the timeout sample stays, and the run reports the
search's error by class and code instead of carrying on). A search that fails after its deadline but before the
meter's deadline timer fired is recorded as a timeout of that probe too, and the run stops with its error. A
search that fails inside its window stops the run with its error and no timeout sample. A write that the store does not
acknowledge within 30 s stops the run with exit 1, and so does a teardown (closing the connection) that fails or
does not finish within 10 s: such a run is reported as an error with the reason, never OK, and suggests no settle
time. Setup (connect, scratch creation, index build) that does not finish within 11 minutes stops the run the same
way, after which the connection is closed and the report is written; that is above the 10 minutes `atlas` waits for
its search index to become queryable. On `pgvector` each setup statement also carries a 30 s client-side
`query_timeout` and the connect a 15 s `connectionTimeoutMillis`. The `pgvector` session also starts with two
server-side limits, sent as startup parameters (so they are the session's defaults; the connection string cannot
override them, since its only allowed parameters are `host`, `port` and `sslmode`): `lock_timeout` 30 s (a statement
waiting on another session's lock, such as `CREATE SCHEMA` behind an open transaction, fails), and
`statement_timeout` of the larger of 30 s and `--give-up-ms` (rounded up to a whole millisecond) + 10 s, plus 60 s
(190 s with the defaults; at most 2147483647 ms). The reason for that
value: it must be above the longest single statement the meter runs. Setup statements and writes are given up
client-side after 30 s, and a search after `--give-up-ms` plus the 10 s grace, so the limit adds 60 s to the
longer of those two, so the server cancels a statement only after the meter has stopped waiting for it, with one
exception at the cap. From `--give-up-ms` 2147413648 up, the limit stays at 2147483647 ms and the 60 s margin
shrinks; from 2147473647 up it is gone: the server can then cancel a search during the meter's 10 s grace (never
before `--give-up-ms` itself ends). The meter sees that search fail during the grace and stops the run with exit 1
(the timeout sample stays). On `atlas` the scratch check, the claiming
`createCollection` and each index-status read carry a 30 s `maxTimeMS`, a server-side limit: a server that stops answering is cut
off by the 11-minute setup deadline only. A PostgreSQL connection that drops during the run
is reported by class and code (for example `pgvector connection failed (ECONNRESET)`) and the run exits 1. Exit: 0 OK, 1 a probe was not returned by a search within `--give-up-ms`, or an error, 2 usage, report file
or connection configuration, 3 p95 over `--expect-max-ms`.

## Reading the report

- **returned by the first search after the write, within the give-up window: X of N**: the headline, a
  measurement. N is the number of first searches the run actually issued (fewer than `--n` when the run stopped
  early). It reads as observed: X of N writes were returned by the first search after them, within `--give-up-ms`.
  A miss means the search path had not returned that write yet (on `pgvector` it can also be a recall miss of the
  approximate index). A hit does not show the store is searchable at commit: an index that updates after the write
  can still catch up before the first search runs, so N of N is compatible with an asynchronous index. 0 of N
  means none of the N first searches returned its write within the give-up window; a first search that returned
  its write only after the deadline counts as not returned within the window, which is not the same as a search
  that missed it.
- **write -> searchable lag p50/p95/p99/max**: from write acknowledged to the first search that returns the
  document within `--give-up-ms`. Each value includes that search's own round trip; its resolution is the poll
  interval plus one round trip. On `atlas` the write must be acknowledged by the server: an unacknowledged write
  concern (`w=0`) is refused at setup and every insert result is checked before the timer starts.
- **suggested settle**: 2 x p99, rounded up to the poll interval. This is a rule of thumb for one host at one
  load level, not a guarantee. Re-measure on the host that serves your users. An INCOMPLETE or errored run
  suggests none (`suggested settle: none`): the searches that succeeded say nothing about a write that never appeared.
  The text report prints this line, and the first-search count once any probe was searched, also when every search
  timed out.
- **index create -> queryable**: paid once per index build, timed from the index create until the index is
  queryable (the server-version query after it is not included). It is reported separately and not mixed into the
  per-write lag.
- A probe that never becomes searchable within `--give-up-ms` counts as a **timeout** and the run is INCOMPLETE.
  It is never silently dropped.

## Limits

- The probes assume the database's public schema is not writable by an untrusted user.
- Use a direct or session-mode connection for `pgvector`. Behind a transaction-mode pooler, each statement can run
  on a different backend, so the meter's session checks (the `SHOW` of both timeouts and `search_path`, and the
  membership guard) only cover the backend that answered them, not necessarily the one that later runs
  `CREATE SCHEMA`, the planner `SET`s or the searches.

## Measured (2026-12-07, one laptop, Docker, loopback, no other load)

| Store | Command | n | First search | Lag p50 / p95 / max | Suggested settle |
|---|---|---|---|---|---|
| Atlas Local 9.0.8 (`mongodb/mongodb-atlas-local@sha256:3e9c43ab…`) | `--target atlas --n 50` | 50 | 0 of 50 | 903 / 1018 / 1033 ms | 2075 ms |
| PostgreSQL 17.12 + pgvector 0.8.7 (`pgvector/pgvector@sha256:b513c485…`) | `--target pgvector --n 50` | 50 | 50 of 50 | 2 / 3 / 5 ms (the first search's round trip) | 25 ms (one poll) |

These are one run each on one host. They are indicative, not a benchmark. Atlas cloud tiers can differ, so measure yours.
The first-search column is an observation (see "Reading the report"), not proof of visibility at commit. The
pgvector run was taken with a version of the meter that installed the `vector` extension itself (the current
meter needs it installed first) and that ran each search inside its own transaction with its planner settings, so
the timed window held those extra statements; the current meter makes the settings once during setup and times
the search alone.

## Known-red proof

- Unit tests (no database; the two drivers are replaced by in-process fakes): a simulated store slower than
  `--expect-max-ms` exits 3; a write that never becomes searchable is reported as a timeout with exit 1, not
  dropped; a hit after the give-up deadline (lag 20 ms, poll 25 ms, give-up 10 ms) exits 1; a slow search cut off
  at the deadline is a timeout and the run goes on; a search that never returns stops the run; a URI variable plus a connection file exits 2; a
  pgvector database without the extension exits 1 having created nothing; `w=0` or an unacknowledged insert on
  `atlas` is refused; a malformed connection setting is never echoed; a scratch name the store refused is never
  reported as scratch to remove; of two runs that both find the same Atlas database empty, only the first claims
  the scratch; a URI put in `ATLAS_CONNECTION_FILE` or `PG_CONNECTION_FILE` never reaches stderr; an incomplete or
  errored run suggests no settle time; the live tests name their scratch before any assertion; a summary of 200,000
  lag samples still gets its min and max.
- `test/classes.test.mjs` (12 rows, each red on the previous version of the meter; the CLI rows run the real CLI in
  a child process, with PostgreSQL URIs that name a unix socket directory that does not exist, so nothing is ever
  sent): a typo after `--help` or a stray positional argument exits 2; an empty `--connection-file` exits 2 instead
  of falling back to `PG_URI`; `--json --help` exits 2 instead of writing a file named `--help`; a blank
  `--expect-max-ms` exits 2 instead of gating at 0; a repeated option exits 2; a `--json` file that is the
  connection file (directly, through a symlink, a hard link or `PG_CONNECTION_FILE`) or an existing file is refused
  and left unchanged; an unreachable URI in a connection file never reaches the output; an empty-but-set or
  wrong-scheme setting exits 2 with fixed text; the report names no host; a write that is never acknowledged stops
  the run instead of hanging; a failed or stuck teardown is an error with no suggested settle; a driver error that
  quotes the host or user is reported by class and code only.
- `test/review-fixes.test.mjs` (14 rows, no database; 13 are red on the previous version of the meter, and one pins
  the finite PostgreSQL `connectionTimeoutMillis` that version already set): a URI without a host (`pgvector`: or a
  database) exits 2 with fixed text; `--dims 2001` or `16001` on `pgvector` exits 2 and leaves an existing `--json`
  file byte-identical; a PostgreSQL connection that drops mid-run is reported by class and code instead of ending
  the process; a setup that never finishes ends in a reported error and a teardown, scratch that a cut-off setup
  step created is still named, every `pgvector` setup statement carries a `query_timeout` and the `atlas` scratch
  check, claiming create and index-status reads carry `maxTimeMS`; a connection close that fails makes the run an
  error on both live adapters;
  slow statements around the search no longer turn an on-time `pgvector` hit into a timeout; a run whose every search
  timed out still prints the first-search count and `suggested settle: none`; index create -> queryable leaves out
  the version query after it.
- `test/review-fixes-2.test.mjs` (10 rows, no database, each red on the previous version of the meter): a repeated
  `host` / `port` parameter, a `dbname` / `database` parameter and a `pgvector` URI without a port exit 2;
  `--overwrite` through `linkdir/../conn.env` does not truncate the connection file; `--give-up-ms 0.1` on the
  simulated target ends instead of hanging; `mongodb://localhost:bad/` exits 2 with an existing `--json` report
  byte-identical, and a `pgvector` client constructor that throws fails the adapter's `init()` (which the CLI runs
  before claiming the report) by class and code; a `vector` type that does not resolve on `search_path` stops
  setup with exit 1 before any scratch; `--give-up-ms` or `--poll-ms` above 2147483647 exits 2 with no report file;
  the first-search line counts the first searches actually issued and carries the give-up-window label.
- `test/review-fixes-3.test.mjs` (12 rows, no database, each red on the previous version of the meter): an Atlas
  `probes` collection another client created after the check is never claimed; a `CREATE SCHEMA` whose reply is
  lost still names the schema, marked not confirmed; a `vector` type that is not the extension's own stops setup
  before `CREATE SCHEMA`; `--dims 8193` or `4294967296` on `atlas` exits 2 with an existing `--overwrite` report
  byte-identical; `--help --n=invalid` exits 2; a query `host=` / `port=` next to the authority's, a bad query port
  and an `options=` parameter are refused; a hard link to the connection file that was read is refused as a report
  even after its pathname was replaced; a connection file or an `--overwrite` report that is a named pipe exits 2 at
  once; a search that fails during the grace period stops the run with its error; no search starts after a late
  wakeup past the deadline; a 0.3 ms search on the real clock never counts as a hit inside a 0.1 ms window.
- `test/review-fixes-4.test.mjs` (4 rows, no database, each red on the previous head): two Atlas runs on the same
  database name submit different claim options, so only the first claims the collection even on a server that
  accepts a repeated identical create; `--help` with an explicit `--target` exits 2 when an option does not fit that
  target; an unconfirmed schema is named for inspection with no removal recommended; a tab, CR or LF in a
  PostgreSQL URI is refused before parsing.
- `test/review-fixes-5.test.mjs` (5 rows, no database, each red on the previous head): the PostgreSQL client's
  startup settings, as the real driver builds them, carry `lock_timeout` 30000 and a finite `statement_timeout`
  above the default give-up window plus grace, sized from `--give-up-ms`; the membership guard's SQL is word for
  word that of `tools/pgvector-filter-recall` and runs before `CREATE SCHEMA`; every catalog read before the guard
  is `pg_catalog`-qualified too (no bare `=`, qualified relations and casts).
- `test/review-fixes-6.test.mjs` (13 rows, no database; 11 red on the previous head, and 2 that the previous head
  also only failed because the new fake speaks the new statements: the units control and the FATAL row): the
  session starts with `search_path` `pg_catalog,public` as a startup parameter; an extension outside `public` is
  refused before any DDL; every statement before the first DDL is a `SHOW` or `pg_catalog`-qualified, and the
  version read is `pg_catalog.current_setting`; the three `SHOW` statements run first; a changed `lock_timeout`,
  `statement_timeout` (`5min`) or `search_path` (a shadow first, `public` first, two settings) is refused before any
  DDL with the fixed text; with a non-default give-up window the session must show that window's
  `statement_timeout`; a connection-ending `FATAL` during `CREATE SCHEMA` is an unknown outcome; and the live
  diagnostic names unconfirmed scratch for inspection only.
- `test/review-fixes-10.test.mjs` (5 rows, no database; 4 red on the previous head bbdc817, 1 guard): an Atlas create
  whose reply is lost names the collection as not confirmed (an "already exists" clears it, a successful create
  confirms it); a search that fails after its deadline, before the deadline timer fires, is recorded as a timeout
  of that probe; a search that fails inside its window is not (the guard); every type and operator class in the
  DDL, writes and searches is schema-qualified; the unconfirmed-create text says the create ended without a
  confirmed result, never "got no reply".
- `test/review-fixes-9.test.mjs` (6 rows, no database; tests only, each pinning shipped behaviour so that a mutated
  copy fails it): `--connection-file` together with `PG_CONNECTION_FILE` / `ATLAS_CONNECTION_FILE` is refused
  before either file is read, and the CLI exits 2 (since the code round); the CLI with `--give-up-ms 45000` builds a
  client that requests `statement_timeout` 115000 (the real driver, its connect replaced); both timeouts are still
  the configured values when `CREATE SCHEMA` arrives (a stateful fake); the live shadow helper refuses a role that
  already has a per-database search_path before its first CREATE, sends exactly one `ALTER ROLE … SET` and then one
  `ALTER ROLE … RESET` (none after the verification read, no replay of a prior value), reports a failed reset at
  once and requires none to be left; the refusal and the reset diagnostic texts are pinned. In
  `test/meter.test.mjs` the Atlas fake now answers a repeated create with identical options OK and refuses
  differing ones, and records every create and insert, so the race and `w=0` rows can fail.
- `test/review-fixes-8.test.mjs` (6 rows, no database, each red on the previous head): a `SHOW search_path` with a
  leading U+00A0, a leading space, a space after the comma (`pg_catalog, public`) or quoted names is refused before
  any DDL; a connection
  string pasted onto an option name (`--connection-filepostgresql://…`) exits 2 without printing it, in-process and
  through the CLI; the unknown-option message is constant.
- `test/review-fixes-7.test.mjs` (5 rows, no database; 4 red on the previous head, 1 guard): `--give-up-ms 20000.5`
  gives a whole-millisecond `statement_timeout` that the session check accepts; an error with an empty message ends
  as ERROR, exit 1 (a teardown failure with an empty message included); an adapter error quoting a database name
  reaches the report by class and code only; the statements before `CREATE SCHEMA` are exactly the three `SHOW`s,
  the extension read and the membership guard (a guard: any added statement fails it); the live shadow case
  changes the role setting with `IN DATABASE` only.
- `test/es-os.test.mjs` (32 rows, no server: the REST endpoints are an in-process fake behind an injected `fetch`
  that hands every URL to Node's real `Request`, which refuses a URL carrying credentials), each run for both
  targets where it applies: the create body pins the vector mapping and names no refresh setting; every write is a
  `PUT ..._doc/<id>?op_type=create` and no request of the run names `refresh`; the receipt carries the effective
  `refresh_interval` and `search.idle.after` (default or set on the index); a probe is a filtered kNN `_search` of
  the documented shape, never a get by id, and a hit with another probe id is not a hit; teardown sends exactly one
  `DELETE`, of this run's index, and other indices survive; a taken name is refused and never deleted; a lost or 5xx
  create is named not confirmed and never deleted, a 4xx create names nothing; a failed, unacknowledged or
  unreachable delete is ERROR, exit 1, no suggested settle, the index named as left in place; a setup that fails
  after the create still deletes it; `--dims` above 4096 / 16000 exits 2 with an `--overwrite` report unchanged and
  no request sent; credentials travel as a basic header (never in a URL), redirects are refused, every call has a
  deadline; the other distribution, or a 200 JSON answer with no version number, is refused before the create; an HTTP error prints its status and type only; a
  failed shard or an unconfirmed write stops the run; the CLI runs end to end from a connection file and exits 1 on
  a failed delete; an `http(s)://` URI on argv exits 2 unechoed; path, query, fragment, no-host, control-character,
  bad-escape and wrong-scheme URIs are refused with fixed text; `describe()` names no user, password or host. A
  mutation check (a `refresh=wait_for` on writes, deleting an unconfirmed index, no redirect guard, no auth header, a
  swallowed delete failure, no id check on a hit, an explicit `refresh_interval` at create) fails at least one row
  each. The fake answers `406` to a request whose body is not labelled `content-type: application/json`, as the real
  servers do, so every row that sends a body also proves that header.
- `test/es-os-review-1.test.mjs` (17 rows, no server; each fails when the code it covers is removed, mutation-checked): every
  request with a body carries `content-type: application/json` and none without one does; a search answered `400`,
  `403` or `503` stops the run with that error after one search and no timeout samples; a search answered
  `timed_out: true` with no failed shard stops the run; the CLI bounds each search by `--give-up-ms` + 70 s
  (`--give-up-ms 600000` gives 670000, the default 190000; read from a spy on `AbortSignal.timeout`); a delete
  answered `404 index_not_found_exception` is ERROR with the index reported as already gone, not left in place,
  while a `404` without that type still names it as left in place; a `403` on the health wait is reported as `HTTP
  403 security_exception`, and a `408` or `200` with `timed_out: true` as the wait that ran out; a server version or
  setting carrying an escape sequence, a line break or an object reaches neither the receipt nor the report, while
  `8.15.0-SNAPSHOT`, `500ms` and `-1` pass unchanged; a URI on port 6000, `06000`, 0 or 10080 exits 2 with fixed text,
  an `--overwrite` report unchanged and no request sent; each of the 82 refused ports is one that Node's own `fetch`
  fails as `bad port` (it does so before opening a socket).
- `test/cross-tool-pg.test.mjs` (52 rows, no database): the same PostgreSQL URIs (valid ones, and ones with no
  host, no database, no port, a tab or carriage return, a repeated, disallowed, percent-encoded or empty query parameter name, a host or port given both after `@` and as
  a parameter, a port that does not parse or is outside 1-65535, a foreign scheme) go to this tool's resolver and to `tools/pgvector-filter-recall/src/connection.mjs`, imported
  from that folder, as `PG_URI` and as a `pg.env` line. Each row expects the same verdict and the same message from
  both. Both tools also refuse a `postgres` or `mongodb` connection string on the command line. The test therefore
  needs that folder next to this one.
- Live, against Atlas Local: `--target atlas --n 10 --expect-max-ms 500` gives
  `verdict: OVER-EXPECTATION: p95 1009 ms > --expect-max-ms 500`, exit 3.
- The live tests assert that every probe is returned by the store's search path within the give-up window, and
  record (never assert) the observed first-search count, because a healthy asynchronous index can read N of N.
  Each names its scratch in a diagnostic before any assertion, so a failed run still names it: scratch this run
  confirmed it created as `scratch left in place by this run`, and an unconfirmed name (a `CREATE SCHEMA` whose
  outcome is unknown) as inspection-only, never as something to remove.
  With `SETTLE_LIVE=1`, a target is skipped only when nothing is configured for it; a configured target whose
  connection does not resolve fails its test (a variable set to an empty value counts as configured, and fails).
- The pgvector live test runs with a non-default give-up window (10 s) and the `statement_timeout` the CLI sets for
  it, so the meter's own `SHOW` check verifies both timeouts and the `search_path` on the connected session before
  any DDL.
- A third live test (pgvector) checks shadowing as a class. Another session creates a new shadow schema named
  `settleshadow_<id>` holding a type named `vector` (a domain over int4), a `current_setting(text)`, `=` operators
  for `(oid, oid)`, `(name, name)` and `("char", "char")` and a `<=>` for `(public.vector, public.vector)`, each of
  which records its call. It then makes that schema first for every new session of the role in this database only
  (`ALTER ROLE CURRENT_USER IN DATABASE <db> SET search_path = <shadow>, pg_catalog, public`, with `<db>` read as
  `quote_ident(current_database())`; the role's sessions in other databases and its own default are not touched)
  and on its own session. Control: a plain new session of the role calls the planted `current_setting` (its own
  recorder row is counted before the guard runs), and the unqualified membership guard is fooled. The meter's own
  connection must still show `search_path` `pg_catalog,public`, run normally (verdict OK), and call no planted name
  (the recorded count does not move); right before its `CREATE SCHEMA`, the test reads `lock_timeout` (`30s`) and
  `statement_timeout` (`80s`, for its 10 s give-up window) on that same connection. The live shadow test refuses to
  run when the role already has a per-database search_path in that database ("this role already has a per-database
  search_path in this database; run the live test on a throwaway database"); it never changes or restores another
  value. It sets the role's search_path for that database only, resets it in its cleanup and checks that none is
  left; a failed reset is reported at once with the manual ALTER ROLE ... RESET command and fails the test. The
  shadow schema is named in a diagnostic and left in place; nothing is dropped.
- A fourth live test (pgvector) sets `lock_timeout = 0` on the meter's own connection right after connect: the meter
  must refuse with the `SHOW` check text naming `lock_timeout`, exit 1, and create no scratch schema.
- The shadow test needs a role that may create a schema, a table, a domain, functions and operators and alter its
  own role (the owner of a throwaway database), and no per-database search_path for that role in that database;
  all pgvector live tests need the `vector` extension in schema `public`.

## Tests

The first command runs all 232 tests; the 4 live ones skip without `SETTLE_LIVE=1` and a configured store. The
second runs the live ones too; replace each `...` with the path of your connection file.

```
node --test test/*.test.mjs
SETTLE_LIVE=1 ATLAS_CONNECTION_FILE=... PG_CONNECTION_FILE=... node --test test/*.test.mjs
```

## Cleanup

The meter creates only inside its scratch object: it never installs an extension, and it removes nothing except,
on `elasticsearch` and `opensearch`, the scratch index it confirmed creating (below). Each run writes into
a new, uniquely named scratch database (Atlas) or scratch schema (pgvector), and the report names what this run
acquired exclusively, and only that (`scratch left in place: ...`). On pgvector that is the schema: `CREATE SCHEMA`
fails when it already exists. If the statement ended without a confirmed result (a lost reply, a timeout, or a
session-ending error), the report names the schema on a separate line, `scratch NOT confirmed (inspect it, do not remove it on the strength
of this report)`, and recommends no removal: the server may have created it for this run, but if the schema already
existed and the lost reply was the "already exists" refusal, the name belongs to someone else. That the schema
exists does not prove this run created it; confirm ownership independently (who created it, what it holds) before
anyone removes it. On Atlas it
is the `probes` collection in the scratch database: the run claims it with an explicit `createCollection`, which
the server refuses when the collection already exists (created by another client or run after the meter checked).
The name is recorded as not confirmed before the create is sent: a successful create lists it as this run's, the
server's "already exists" clears it, and a create that ended without a confirmed result (a lost reply) leaves it
listed as `NOT confirmed`, for inspection only. The create's options carry a validator (switched off, so it checks
nothing) named after a random id drawn for each run, so two runs never send identical options: even a server that
answers a repeated create with identical options OK refuses the second run's. A name the store refused (an Atlas database that already holds
collections, a `probes` collection that already exists, a pgvector schema that already exists) is never listed. On
`atlas` and `pgvector` the meter never removes anything. On `elasticsearch` and `opensearch` it removes the scratch
index it confirmed creating, at teardown, and nothing else (see "Elasticsearch and OpenSearch"); a failed removal
is exit 1 and the index is listed as `scratch left in place`, or, when the server answers that it no longer exists,
as `scratch already gone at teardown`. The
simplest cleanup is to run against a throwaway container and stop it when you are done. On a shared store, have
the store's owner remove a scratch collection or schema the report lists as `scratch left in place` with their
usual admin tooling; a name listed as `NOT confirmed` is for inspection only, as above.
