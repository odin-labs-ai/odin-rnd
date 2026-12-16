# Agent trace replay

Pilot introduced 14 December 2026. A browser-only JSONL viewer at `projects/agent-trace-replay/`.

This viewer helps readers inspect long agent sessions. [mindwalk](https://github.com/cosmtrek/mindwalk) provided the replay/map/report separation idea. This is an independently authored bounded adapter and viewer; no upstream code or dependencies are incorporated. Unlike mindwalk's optional evaluation path, it has no model analysis or provider connection. It is an Odin R&D tool, not a deployment into the private Lens runtime.

## Contract

Open a UTF-8 JSONL/NDJSON file of at most 2 MiB, 10,000 lines and 20,000 normalized events. Text plus tool names, call IDs and timestamps are limited to 128 Ki characters per event and 2 Mi characters in total. Structured tool content is compact JSON with a maximum nesting depth of 64; an exceeded bound refuses the whole trace. The parser supports the shapes enumerated on the page and reports malformed/unsupported records. One source line may produce several events. File order is authoritative; timestamps are displayed rather than used to reorder evidence. Repeated emitted messages stay repeated. Tool outputs are correlated only when a format/call-ID pair identifies one call.

Only `is_error: true` on a Claude `tool_result` supplies an explicit failure marker. Codex result outcomes and top-level Claude result outcomes are not classified. Anthropic documents the tool-result flag in its [tool call handling reference](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls). The synthetic example includes ordinary Codex output and a Claude tool-result error; it makes no claim that Codex emits a failure flag. Output prose, missing tools and unsupported records cannot establish successful completion. Images, reasoning and custom tool formats are not replayed. A synthetic example exercises both supported formats; it is not a recorded customer/Odin run or a performance benchmark.

## Data flow

The host serves HTML, JavaScript, styles and fonts. The file input reads bytes with File.arrayBuffer() and decodes them with a fatal UTF-8 TextDecoder before parsing; invalid UTF-8 is refused explicitly. The parser and renderer run in the same browser tab. Content-Security-Policy sets connect-src to none and prohibits inline scripts, form submission, objects and base URL changes. All imported data uses textContent, never HTML or executable commands. The common build may inject measurement scripts; script-src self and connect-src none constrain their script loading and connections. Page assets and links still use the network. The viewer has no storage/export/model API. Clear resets viewer references and invalidates pending file reads; it does not guarantee memory erasure or change the source file.

## Validation

`node --test scripts/trace-replay.test.mjs` covers format adapters, correlation boundaries, malformed/unknown records, file/line/event bounds, repeated messages and inert text handling. Full repository checks use `pnpm test`, `pnpm experiment`, `pnpm build`, `pnpm check` and the normal public-site leak gate. Browser acceptance must exercise real file selection, example/clear, search/type filter, stepping, explicit-failure navigation, mobile reading and local-only network behavior. Live acceptance must identify the deployed source via `data/site.json`, then repeat those interactions against that deployment; a merged PR or HTTP 200 alone is insufficient.
