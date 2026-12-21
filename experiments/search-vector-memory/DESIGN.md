# Search and vector search on an agent-memory workload: design draft

Authored 2026-12-21. Status: **draft, not frozen, not run.** This is the design the advocate reviews will answer. Nothing
here is measured. The plan in `preregistration.json` is a draft (`freeze.status: "draft"`); everything it still has to
pin is listed in `freeze.toFreeze`. Its experiment number is assigned when it freezes, as the next free number at that
moment. Until then it is not on the experiment ledger.

## Why this study

EXP 020 (MongoDB on its home ground) named "search / vector search" as out of scope: "Not verified here, so out of
scope. It is named next to S5 for the next study" (its FREEZE-NOTES.md). EXP 010 excluded vector search (its
operation O17) because MongoDB Community served it through a separate search process: "a capability check, not a
wire-compatibility case". This is that capability study.

An agent's memory is written in small pieces, read back by similarity under filters (whose memory, which project,
which time range), corrected, deleted, and sometimes moved to another store. The questions that matter to an owner of
that memory are not only "how fast", but:

1. After a write is acknowledged, how long until a search can find it?
2. With a filter, does the vector search return the true nearest neighbours?
3. Does a tenant filter ever let another tenant's record through?
4. After a delete is acknowledged, is the record never returned again?
5. Can the whole memory be exported from one engine and imported into another without losing or changing a record?

The verdict is per scenario. There is no overall winner.

## Odin's current pattern (read from its code, without private detail)

Odin runs its memory stores on PostgreSQL with pgvector. At least one of them runs its similarity query as an exact
scan: cosine distance over the whole filtered set, ordered and limited, with metadata filters in SQL and no vector
index. EXP 010 recorded vector search as "HNSW cosine" (O17). The two PostgreSQL shapes below cover both readings; which
shape each store uses today is read again from its code at the freeze and stated in the freeze notes.

## Arms

Each arm gets its best realistic design. Images are pinned by tag and digest at the freeze, never `latest`.

| Arm | Engine | Shape |
|---|---|---|
| `elasticsearch` | Elasticsearch, a 9.x release | One node. A `dense_vector` field with the engine's documented HNSW index, a `keyword` tenant field, a `text` field. kNN through the `knn` search option with its `filter`. |
| `opensearch` | OpenSearch, a 3.x release | One node. A `knn_vector` field with the k-NN plugin, the method and engine the advocate picks, a `keyword` tenant field, a `text` field. Filtered kNN through the plugin's filtering. |
| `mongodb-atlas-local` | MongoDB with its search process (the Atlas Local image) | One-member replica set with the search process in the same image. A `vectorSearch` index with the tenant and namespace fields indexed as `filter` (the documented requirement for filtering), and a search index for text. Queries through `$vectorSearch` and `$search`. |
| `pgvector-exact` | PostgreSQL 17 with pgvector | Odin's pattern: a `vector` column, B-tree indexes on the filter columns, **no vector index**. Exact cosine order. Text through a `tsvector` column with a GIN index. |
| `pgvector-hnsw` | PostgreSQL 17 with pgvector | The same table plus an HNSW index (cosine). `hnsw.ef_search` and `hnsw.iterative_scan` are set explicitly, never left to the version default (pgvector documents that 1.0 changed the iterative-scan default). |

**Same data, same vectors, every arm.** The vectors are computed once, outside every arm, and loaded as the same
float32 bytes into each engine. One dimension (proposed: 768), one metric (cosine), one file, one sha256. No arm
re-embeds, normalises differently or picks its own dimension. Quantisation is an index option; if an arm's best design
uses one, it is named and frozen, and the arm's recall is measured against the same exact ground truth as every other.

**Equal resources.** Every engine container gets the same CPU and memory cap (proposed: 4 CPU, 16 GB), including any
sidecar process it needs (the search process for MongoDB). JVM heaps, caches and `shared_buffers` are set explicitly
inside that cap, never left to image defaults. The client runs in its own container with its own cap. One arm runs at a
time; the others are stopped.

**Host.** A dedicated cloud host used by nothing else. Before each counted run, the runner records the CPU model,
kernel, memory, the disk's fsync rate (`fio --fsync=1`), the load average over the previous minute and the list of
running containers; a run that starts with another workload present is not counted.

## Workload

Synthetic agent-memory records from a seeded generator, sized from Odin's recorded memory store (~15.5k rows, as in
EXP 010's design study): **1×** and **10×**. Each record has an id, a tenant, a namespace, a key, an owner, a creation
time, a short text and its vector. Tenant sizes are skewed: a few large tenants and many small ones, so filters run at
roughly 30 %, 3 % and 0.3 % selectivity.

- **Vectors.** One pinned open-weights text-embedding model computes every vector once. The model, its revision and
  the vector file's sha256 are frozen; the file is the input, not a recipe, because re-embedding is not bit-for-bit
  stable across hardware.
- **Queries.** A held-out set of query texts, embedded the same way, crossed with the filter cells (none, tenant,
  tenant + namespace prefix + time range).
- **Ground truth.** Computed outside every arm: brute-force cosine in float64 over the same float32 vectors, with the
  same filter applied, ties broken by id. Its file and sha256 are frozen with the vectors. A result tied with the k-th
  neighbour counts as correct.

## Scenarios

**S1, write → searchable lag (the settle meter).** Write one record, wait for the engine's own durable acknowledgement,
then search for it in a loop at a frozen poll interval until it is returned or a frozen timeout passes. Two probes per
write: a text query on a token unique to the record, and a kNN query with its own vector under its tenant filter.
- Cells: (a) the engine as configured by its advocate, with searches running; (b) after the engine has had no search
  traffic for longer than its documented idle threshold (Elasticsearch documents that a shard with no search traffic
  for `index.search.idle.after`, default 30 s, gets no background refresh until a search arrives, unless
  `refresh_interval` is set explicitly); (c) **forced-refresh variant**: each arm's documented control that makes a
  write visible before the acknowledgement returns (`refresh=wait_for` on Elasticsearch and OpenSearch). Where an
  engine documents no such control, (c) is reported as "no equivalent control", not as a failure. PostgreSQL makes a
  committed row visible to the next statement, so for both PostgreSQL arms (c) is the same as (a), reported as such.
- Gate: every write is found before the timeout. Primary: lag p95 in cell (a). Reported: p50, p95, max, the share
  found on the first search, every cell.

**S2, filtered kNN recall@k against exact ground truth.** k = 10. Each arm runs at the search-effort setting its
advocate freezes (`num_candidates`, `ef_search`, `numCandidates` or the plugin's equivalent), and across a frozen sweep
of that knob, so the recall-versus-latency curve is published too.
- Calibration gate: `pgvector-exact` must reach recall@10 = 1.0 on every query. If it does not, the harness or the
  ground truth is wrong and the scenario is `invalid`.
- Primary, per selectivity cell: mean recall@10 at the frozen setting, and query p95 for arms that meet a recall bar
  (proposed: 0.95). Reported: the whole curve, under-filled results (fewer than k returned when k matching records
  exist), every cell.

**S3, tenant-isolated filtered search.** Every query carries a tenant filter in the engine's native filter path. It
includes tenants smaller than k, so an engine that pads its answer has only other tenants' records to pad with.
- Gate: zero records from another tenant in any answer, at every scale and setting, including the sweep in S2.
- Reported: recall@10 inside the tenant, and under-fill.

**S4, delete → never returned again (deletion conformance).** Delete a frozen sample of records by id. Probe each with
a get by id, a text query on its unique token, and a kNN query with its own vector (if it were present it would be the
nearest neighbour) under its tenant filter, at four points:
(a) immediately after the delete is acknowledged;
(b) after the arm's settle (its S1 forced-refresh control where one exists, otherwise its measured S1 p95 plus a frozen
margin);
(c) after a restart of the engine;
(d) after the engine's own maintenance: a segment merge on Elasticsearch and OpenSearch, `VACUUM` on PostgreSQL, the
equivalent the MongoDB advocate names, if any.
- Gate: zero deleted records returned by any probe at (b), (c) and (d). Reported: (a), and the delete → invisible lag
  measured the same way as S1.

**S5, export → import across engines (migration conformance).** Export the 10× set from each engine through its
documented bulk read path, convert it to the canonical form below, import it into each other engine through its
documented bulk write path, export it again and compare. Every ordered pair of the four engines (the two PostgreSQL arms
share one table, so PostgreSQL counts once): 12 pairs.
- **Canonical record form:** JSON Lines, keys sorted, text in Unicode NFC, times as UTC RFC 3339 with milliseconds, the
  vector as base64 of its little-endian float32 bytes. A record's digest is the sha256 of its canonical line; the set
  digest is the sha256 of the sorted record digests.
- Gate: zero lost records (by id) and zero changed records (by digest). A record whose vector comes back quantised,
  rounded or missing from what the engine returns counts as **changed**, reported apart from **lost**.
- Reported: per pair, lost and changed counts, wall time and bytes moved.

## Counted runs, noise and reporting

- **Runs.** At least 3 counted runs per cell, after one discarded warm-up pass, with the arm order rotated between
  runs.
- **Noise band.** For each arm and cell, the band is the range of the per-run values of the primary metric across its
  counted runs. Two arms differ only when their bands do not overlap **and** the margin holds (proposed: 20 % on the
  median). Inside the band is "no difference".
- **Every number** in the results carries the exact command that produced it (with the source commit), its window
  (UTC start and end) and its n. A number without them is not published.

## Verdicts (per scenario, no overall winner)

- **S1, S2:** `leads:<arm>` when one arm beats every other arm's best variant on the primary metric outside the noise
  band and by the margin in every counted run; otherwise `no-leader`. In S2, only arms that meet the recall bar can
  lead on latency.
- **S3, S4:** per arm, `conforms` or `does-not-conform`.
- **S5:** per ordered pair, `conforms` or `does-not-conform`.
- **`invalid`:** a cell incomplete, a pin drifted, a calibration gate failed, or the host was not quiet.
- **Publication:** every cell, every variant, every outcome, including the ones that fail.

## Reviews before the freeze

**One advocate per arm: five reviews.** The two PostgreSQL shapes get one advocate each, because they argue opposite
cases: the exact-scan advocate defends "no vector index at this scale"; the HNSW advocate defends the index. Each
advocate is an independent reviewer with fresh context, briefed to give its arm its best realistic design and to veto
strawmen. The reviews are published verbatim in `reviews/`, and `FREEZE-NOTES.md` states how each veto was resolved,
as in EXP 020 and EXP 021. Each advocate and the design author record a prediction per scenario before the freeze.

## Open questions for the advocates

1. The dimension (768 proposed) and the embedding model.
2. Whether a 100× scale is needed for the HNSW shapes to matter, and whether the host can hold it for every arm.
3. Each arm's index options, quantisation and search-effort setting.
4. MongoDB: the Atlas Local image, or MongoDB Community with its search process as a separate container.
5. The recall bar, the margin and the S4 settle margin.

## Licences (read 2026-12-21 from the primary sources listed in `preregistration.json`)

Every engine is run unmodified as a black box. No engine source is copied here; nothing is redistributed.

| Component | What its primary source states |
|---|---|
| Elasticsearch source | The repository's `LICENSE.txt`: the default is a triple licence under AGPL-3.0-only, SSPL v1 and the Elastic License 2.0, unless a file header says otherwise; code under the Elastic License 2.0 alone is only in `x-pack`. |
| OpenSearch source | Apache License 2.0 (`LICENSE.txt`). |
| MongoDB server | Server Side Public License v1 (`LICENSE-Community.txt`). |
| MongoDB search process (`mongot`) | Its README: all versions are published under SSPL v1. |
| Atlas Local image | Its Docker Hub page says the licences depend on the image used and lists the licence files inside it. They are read from the pinned image at the freeze. |
| PostgreSQL | The PostgreSQL Licence (`COPYRIGHT`). |
| pgvector | The PostgreSQL Licence (`LICENSE`). |

The licence of each pinned container image (not only the source) is read from the image itself at the freeze and
recorded beside its digest.

## Out of scope (named, not judged)

Lexical relevance quality (ranking), hybrid ranking, multi-node clusters and sharding, managed cloud services, cost per
query at scale, and the quality of the embedding model itself.
