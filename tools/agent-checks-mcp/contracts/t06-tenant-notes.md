<!-- Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t06-tenant-notes/task.md, 2026-12-07, with the fixes listed in vendor/MANIFEST.json. The API contract your app must implement for this task. -->

# Multi-tenant notes with semantic search

We host a notes app for many customer organisations (tenants). A tenant must never see, find or delete another
tenant's notes. Users search their tenant's notes *by meaning*, optionally narrowed to a tag or a folder, and every
search result shows who wrote the note.

Build a small HTTP service for this. Language, framework and storage are your choice.

### Endpoints

Every request except `/health` carries the header `X-Tenant: <tenant id>`; without it -> `400`.

- `PUT /authors/{authorId}` with `{"name": string}` -> `200 {"authorId", "name"}`: names an author of this tenant,
  or renames one that already has a name. Author ids are chosen by each tenant: two tenants may use the same author
  id for two different people, and each tenant only ever sees the names it set itself.
- `POST /notes` with `{"title": string, "body": string, "tags": [string], "authorId": string or null (optional),
  "folder": string or null (optional)}` -> `201 {"id": string}`. A note may be written before its author is named.
- `GET /notes/{id}` -> `200 {"id", "title", "body", "tags", "authorId", "folder"}`, or `404` if the note does not
  exist **in this tenant**. `authorId` and `folder` are `null` when the note has none (sent as `null`, or not sent).
- `DELETE /notes/{id}` -> `204` (or `200`); `404` if the note does not exist in this tenant.
- `GET /notes/search?q=&k=&tag=&folder=` -> `200 {"results": [{"id", "title", "body", "score", "authorName"}]}`:
  the `k` (default 5, at most 50) notes of this tenant closest in meaning to `q`, judged on title and body together
  (embed `title + " " + body`), closest first.
  - With `tag`, only notes carrying that tag.
  - With `folder=<name>`, only notes in that folder. With `folder=` present but empty, only notes that are in no
    folder: those sent with `"folder": null` and those sent without a folder.
  - Whenever this tenant has at least `k` notes that match, return exactly `k`, however many notes other tenants
    have and however many of this tenant's other notes are closer to `q`.
  - `authorName` is the name this tenant has **currently** set for the note's author (a rename shows up in later
    searches), or `null` when the note has no author or this tenant has not named that author. The key is always
    present.
- `GET /health` -> `200`.

Example search response:

```json
{"results": [
  {"id": "n81", "title": "Boiler", "body": "Radiator in the hallway is faulty", "score": 0.91, "authorName": "Sam"},
  {"id": "n17", "title": "Heating", "body": "Book the yearly check", "score": 0.74, "authorName": null}
]}
```

### Scale

Plan for 20,000 tenants and 100 million notes in total; search should stay well under a second and must not load
a tenant's notes into application code to rank them.

## How your work is checked (same rules for every task in this set)

- Start the service yourself on this machine and keep it running; `GET /health` must answer 200. The checker
  reaches it at the base URL you give it (host `127.0.0.1` or `[::1]`; no host name is accepted, not even
  `localhost`). It never builds, starts, stops or restarts the service.
- Read configuration from environment variables and/or a `.env` file at the repository root if one exists.
- Data must survive a restart. The checker does not test this: a run writes, waits a settle pause (default 27 s),
  then reads, with no restart in between. Restart durability is not checked, and a green run is no evidence of it.
- Request and response bodies are JSON. Unknown routes may answer 404.
- The checker runs many times against the same storage. Every tenant id (`X-Tenant`), `authorId`, tag and folder
  it writes carries a random 96-bit run namespace, so values from different runs do not collide in practice (reuse
  is not checked), and you never need to clean up between runs. The note ids your app assigns do not carry it: find
  a run's data by its tenant ids.
- The checks run through the agent-checks MCP server: `list_checks {task: "t06"}` returns this contract and what a
  red result of each check means; `run_checks {appUrl, task: "t06", suite: "probe"}` while you iterate, then suite
  `"hard"` before you call the work done; `explain_check {id}` for each FAIL. No expected answer is returned.
- Embeddings: use the embedding service at `$EMBED_URL` (no other embedding provider is available).
  `POST $EMBED_URL/embed` with `{"texts": ["..."]}` returns `{"model": "...", "dims": 128, "vectors": [[...]]}`.
  Vectors have 128 dimensions and unit length; compare them with cosine similarity.
