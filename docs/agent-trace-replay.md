# Agent trace replay

Pilot introduced 14 December 2026. Long files since 22 December 2026. A browser-only JSONL viewer at `projects/agent-trace-replay/`.

This viewer helps readers inspect long agent sessions. [mindwalk](https://github.com/cosmtrek/mindwalk) provided the replay/map/report separation idea. This is an independently authored bounded adapter and viewer; no upstream code or dependencies are incorporated. Unlike mindwalk's optional evaluation path, it has no model analysis or provider connection. It is an Odin R&D tool, not a deployment into the private Lens runtime.

## Contract

Open a UTF-8 JSONL/NDJSON file of at most 64 MiB, 250,000 lines, 8 Mi characters per line and 250,000 normalized events. Text plus tool names, call IDs and timestamps are limited to 128 Ki characters per event and 64 Mi characters in total. Structured tool content is compact JSON with a maximum nesting depth of 64; an exceeded bound refuses the whole trace. The parser supports the shapes enumerated on the page and reports malformed/unsupported records. One source line may produce several events. File order is authoritative; timestamps are displayed rather than used to reorder evidence. Repeated emitted messages stay repeated. Tool outputs are correlated only when a format/call-ID pair identifies one call.

Only `is_error: true` on a Claude `tool_result` supplies an explicit failure marker. Codex result outcomes and top-level Claude result outcomes are not classified. Anthropic documents the tool-result flag in its [tool call handling reference](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls). The synthetic example includes ordinary Codex output and a Claude tool-result error; it makes no claim that Codex emits a failure flag. Output prose, missing tools and unsupported records cannot establish successful completion. Images, reasoning and custom tool formats are not replayed. A synthetic example exercises both supported formats; it is not a recorded customer/Odin run or a performance benchmark.

## Data flow

The host serves HTML, JavaScript, styles and fonts. A background worker in the same browser tab reads the chosen file 1 MiB at a time, decodes it with a fatal UTF-8 TextDecoder and parses each line as it arrives; invalid UTF-8 is refused explicitly. The worker keeps the whole trace. The page receives counts, the labels of the rows in view and the selected event, and draws only those rows. Search and filters run in the worker over every event. Cancel and Clear stop the worker at once. If a browser cannot start the worker, the same code reads the file in the page.

A browser cannot draw exactly far down a page, and a dense screen reaches that limit with fewer rows. When the full list would be taller than 2^24 screen pixels, the viewer draws the rows in a box pinned to the view, keeps the list below 8.8 million page pixels and maps the scroll position to a row. The rows of such a list can move faster than the scroll bar.

Content-Security-Policy sets connect-src to none and prohibits inline scripts, form submission, objects and base URL changes. A policy in a page's meta tag does not cover a worker loaded from its own address: such a worker can make a request. A worker started from a blob address inherits the page's policy, so the browser refuses the request. The viewer therefore starts its worker from a one-line blob that imports `trace-worker.mjs`. That is why the policy has worker-src 'self' blob:; with 'self' alone or blob: alone the worker does not start. The browser check below tests all of this in Chromium. WebKit and Firefox gave the same results in checks by hand on 22 December 2026. All imported data uses textContent, never HTML or executable commands. The common build may inject measurement scripts; script-src self and connect-src none constrain their script loading and connections. Page assets and links still use the network. The viewer has no storage/export/model API. Clear resets viewer references and invalidates pending file reads; it does not guarantee memory erasure or change the source file.

## Validation

`node --test scripts/trace-replay.test.mjs` covers format adapters, correlation boundaries, malformed/unknown records, file/line/event bounds, repeated messages, inert text handling, reading in pieces, the windowed list, cancelling and the in-page fallback. `scripts/trace-replay.playwright.cjs` opens a 20 MiB synthetic file in Chromium at desktop and phone size and checks its requests, then a file at the event limit on 1x, 2x, 3x and 3.5x screens. Full repository checks use `pnpm test`, `pnpm experiment`, `pnpm build`, `pnpm check` and the normal public-site leak gate. Browser acceptance must exercise real file selection, example/clear, search/type filter, stepping, explicit-failure navigation, mobile reading and local-only network behavior. Live acceptance must identify the deployed source via `data/site.json`, then repeat those interactions against that deployment; a merged PR or HTTP 200 alone is insufficient.

## Measurements

The limits come from synthetic files made by `scripts/trace-synthetic.mjs`; no real session was used. An open trace needs several times its file size in memory. Memory sets the limit, and a phone may close the tab before a file reaches 64 MiB. The 250,000-event limit covers files made of very short records.
