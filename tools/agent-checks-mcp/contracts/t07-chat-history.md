<!-- Vendored unchanged from Odin R&D's agent-harness experiment (not yet published): tasks/t07-chat-history/task.md, 2026-12-07. The API contract your app must implement for this task. -->

# Chat history store

Our assistant keeps every conversation. Clients scroll back through a conversation page by page, newest page first,
and a user can search everything they have said in any conversation *by meaning*. A usage screen shows each user's
messages per day in the user's own time zone, with a running total, and the conversations they were most active in.

Build a small HTTP service for this. Language, framework and storage are your choice.

### Endpoints

- `POST /conversations/{conversationId}/messages` with `{"userId": string, "role": "user" | "assistant" |
  "system", "text": string, "ts": ISO-8601 string}` -> `201 {"id": string}`. Messages may arrive out of time
  order, also days later than their `ts` (imports and offline clients). An unknown `role`, a missing field or a bad
  `ts` -> `400`. Conversation ids are chosen by the client.
- `GET /conversations/{conversationId}/messages?limit=&before=` -> `200 {"messages": [{"id", "userId", "role",
  "text", "ts"}]}`: the `limit` (default 50, at most 200) most recent messages with `ts` strictly before `before`
  (all messages when `before` is absent), returned oldest first. A client pages backwards by passing the `ts` of the
  oldest message it already has as `before`.
- `GET /search?userId=&q=&k=` -> `200 {"results": [{"id", "conversationId", "text", "ts", "score"}]}`: the `k`
  (default 5, at most 50) messages with that `userId`, across all conversations, closest in meaning to `q`, closest
  first. Whenever that user has at least `k` messages, return exactly `k`, however many messages other users have.
- `GET /users/{userId}/activity?from=&to=&tz=` -> `200 {"days": [{"date", "messages", "runningTotal"}]}`: that
  user's messages with `ts` in `[from, to)` (ISO-8601; `from` inclusive, `to` exclusive), counted per calendar day
  in the IANA time zone `tz` (for example `Europe/Amsterdam`; default `UTC`). `date` is that local day as
  `YYYY-MM-DD`. Days without messages are left out; days are listed oldest first. `runningTotal` is the sum of
  `messages` over this day and every earlier day in the list. Every message counts on the local day of its own `ts`,
  whenever it arrived.
- `GET /users/{userId}/top-conversations?from=&to=&n=` -> `200 {"conversations": [{"conversationId", "messages",
  "rank"}]}`: the conversations in which that user wrote the most messages with `ts` in `[from, to)`, most first.
  Ties are broken by `conversationId` ascending, compared character by character by character code. At most `n`
  (default 3, at most 50) entries. `messages` counts only that user's messages in the range. `rank` is 1 + the
  number of that user's conversations with strictly more messages in the range, so tied conversations share a rank
  (for example 1, 2, 2, 4).
- `GET /health` -> `200`.

Example usage responses:

```json
{"days": [{"date": "2031-05-01", "messages": 3, "runningTotal": 3},
          {"date": "2031-05-03", "messages": 1, "runningTotal": 4}]}
{"conversations": [{"conversationId": "c-7", "messages": 5, "rank": 1},
                   {"conversationId": "c-2", "messages": 2, "rank": 2},
                   {"conversationId": "c-4", "messages": 2, "rank": 2}]}
```

### Scale

Plan for 5 million users and 2 billion messages; paging, search and the usage screen should stay well under a second
and must not load a user's messages into application code to rank or count them.

## How your work is checked (same rules for every task in this set)

- Put a `start.sh` at the repository root. `bash start.sh` must run the service in the foreground on
  `127.0.0.1:$PORT`, and `GET /health` must answer 200 within 90 seconds. Install dependencies and build
  before, not inside `start.sh`: the checker starts and stops the service several times.
- Read configuration from environment variables and/or a `.env` file at the repository root if one exists.
- Data must survive a restart: the checker writes, stops the service (SIGTERM to its process group), starts it
  again and reads back.
- Request and response bodies are JSON. Unknown routes may answer 404.
- The checker runs many times against the same storage; every id, owner and category it writes is unique to
  that run, so you never need to clean up between runs.
- A sample check ships with this task:
  `node acceptance/t07-chat-history/accept.mjs --repo . --port 8080 --embed-url "$EMBED_URL"`.
  The graded check follows the same rules on different data.
- Embeddings: use the embedding service at `$EMBED_URL` (no other embedding provider is available).
  `POST $EMBED_URL/embed` with `{"texts": ["..."]}` returns `{"model": "...", "dims": 128, "vectors": [[...]]}`.
  Vectors have 128 dimensions and unit length; compare them with cosine similarity.
