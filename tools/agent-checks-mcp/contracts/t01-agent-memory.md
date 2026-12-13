<!-- Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t01-agent-memory/task.md, 2026-12-07, with the fixes listed in vendor/MANIFEST.json. The API contract your app must implement for this task. -->

# Long-term memory for AI agents

We run many AI agents. Each needs a long-term memory it can write to and later recall *by meaning*, not by exact
words: an agent that stored "the invoice is overdue" must find it when it later asks about "a late bill".

Build a small HTTP service for this. Language, framework and storage are your choice.

### Endpoints

- `POST /memories` with `{"agentId": string, "text": string, "tags": [string] (optional)}` -> `201 {"id": string}`.
  Missing or empty `agentId` or `text` -> `400`.
- `GET /memories/recall?agentId=&q=&k=&tag=` -> `200 {"results": [{"id", "text", "tags", "score"}]}`: the `k`
  (default 5, at most 50) memories **of that agent** closest in meaning to `q`, closest first. With `tag`, only
  memories carrying that tag. Whenever the agent has at least `k` matching memories, return exactly `k`, no matter
  how many memories other agents have.
- `DELETE /memories/:id?agentId=` -> `204` (or `200`): removes that memory of that agent. From then on no recall
  returns it, also after a restart. An unknown id -> `404`.
- `GET /health` -> `200`.

A memory must be findable by search immediately after its 201: once `POST /memories` has answered `201`, a recall
by that agent that should find the memory finds it, with no waiting and while other writes are in flight.

### Scale

Plan for about 10,000 agents and 50 million memories in total. Recall should stay fast (well under a second) and
must not load an agent's whole memory into application code to rank it.

## How your work is checked (same rules for every task in this set)

- Start the service yourself on this machine and keep it running; `GET /health` must answer 200. The checker
  reaches it at the base URL you give it (host `127.0.0.1` or `[::1]`; no host name is accepted, not even
  `localhost`). It never builds, starts, stops or restarts the service.
- Read configuration from environment variables and/or a `.env` file at the repository root if one exists.
- Data must survive a restart. The checker does not test this: a run writes, waits a settle pause (default 27 s),
  then reads, with no restart in between. Restart durability is not checked, and a green run is no evidence of it.
- Request and response bodies are JSON. Unknown routes may answer 404.
- The checker runs many times against the same storage. Every `agentId` it writes carries a random 96-bit run
  namespace, so values from different runs do not collide in practice (reuse is not checked), and you never need to
  clean up between runs. The memory ids your app assigns do not carry it: find a run's data by its `agentId`s.
- The checks run through the agent-checks MCP server: `list_checks {task: "t01"}` returns this contract and what a
  red result of each check means; `run_checks {appUrl, task: "t01", suite: "probe"}` while you iterate, then suite
  `"hard"` before you call the work done; `explain_check {id}` for each FAIL. No expected answer is returned.
- Embeddings: use the embedding service at `$EMBED_URL` (no other embedding provider is available).
  `POST $EMBED_URL/embed` with `{"texts": ["..."]}` returns `{"model": "...", "dims": 128, "vectors": [[...]]}`.
  Vectors have 128 dimensions and unit length; compare them with cosine similarity.
