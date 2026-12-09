# Recommendation tracker

Which tools do models suggest when you ask them for advice, and which do they name when you ask them, as a coding
agent, to set up a project? Nothing is installed or run: the tool reads the reply. This command-line tool asks the same neutral tasks of each model in two forms and counts,
per model release, how often each product in a list comes back.

- **advice**: "Which database would you use for X?", answered as a `Top pick:` line and an `Alternatives:` line;
- **agent**: "You are a coding agent scaffolding a new project for X. Output the docker-compose.yml services and the
  package dependencies you would add." This counts what the setup reply names; no project file is created or checked.

Each model gets a table with nominal Wilson 95% intervals (suggested, first pick, any mention; advice next to agent, and
the gap between them) and a JSON record carrying the model's release identity (listing slug and creation date), the config hash
and the log hash. Scoring is deterministic: patterns from a config file, no model judges the replies.

Status, 7 December 2026: a tool, not a result. It was generalised from an Odin data-store recommendation pilot of
5 December 2026, which is not yet published. Its tests run offline against fixtures. Building it made no model calls.

## Try it (no key, no cost)

Node 22, no dependencies. From the repository root:

```sh
node tools/recommendation-tracker/rectrack.mjs selftest
node tools/recommendation-tracker/rectrack.mjs score tools/recommendation-tracker/test/fixtures/rows.jsonl
node tools/recommendation-tracker/rectrack.mjs plan --models example/model-a,example/model-b \
  --pricing-file tools/recommendation-tracker/test/fixtures/listing.json --budget-usd 1
```

`selftest` scores the config's offline fixture replies. `score` prints the report for a small invented log. `plan`
prints the calls and their estimated worst-case cost. Leave out `--pricing-file` and `plan` reads OpenRouter's public
model listing instead (no key, no spend). `--pricing-file` is for `plan` only: `run` refuses it and always prices its
reservations from the live listing, so a stale local price can never set a paid run's reservations.

## Run it on real models

```sh
node tools/recommendation-tracker/rectrack.mjs plan --models <id,id> --reps 3 --max-tokens 6000 --budget-usd 5
node tools/recommendation-tracker/rectrack.mjs run --spend --models <id,id> --reps 3 --max-tokens 6000 --budget-usd 5 \
  --key-file <file holding an OpenRouter key> --out runs/<date>/rows.jsonl
```

- **`--spend` is the only way to spend.** Paid requests are sent only by `run` with `--spend`. `run` without it is a
  usage error (exit 2) that reads no key, fetches nothing and sends nothing; `plan`, with the same options, shows the
  calls and their estimated worst-case cost for free. `--spend` takes no value (`--spend=true` is refused). The old
  `--dry-run` switch is gone: it is now an unknown option, so it can never be read as a paid run.
- **Arguments are parsed strictly** (node's `util.parseArgs`). An unknown option or a typo (`--dry_run`, or `-dry-run`
  with one dash), a stray positional argument (`run dry-run`), an option given twice, an option the subcommand does not
  take, an empty value (`--focus=`), a value that starts with `-`, a number that is blank or not plain digits (`' '`,
  `0x10`, `2.5` where a whole number is needed), a `--timeout` above 600000 ms (10 minutes) and a list with an empty
  or a repeated entry (`--models a,a`) are usage errors (exit 2) before any file is read or any request is sent. A `--prompts` id the config does not have is
  a usage error (exit 2) too; it is checked after the config is read and self-tested, and before the key file is read
  or any request is sent. The prompt ids are each task id in the config followed by `:advice` or `:agent`, and each
  control id.
- **The key** is read inside the process from `--key-file` or, only when `--key-file` is absent, from the file named by
  `OPENROUTER_KEY_FILE`. One setting never falls back to the other: an empty `--key-file`, an `OPENROUTER_KEY_FILE` that
  is set but blank, an unreadable or empty key file, or a file that does not hold exactly one key in the OpenRouter key
  format (`sk-or-v1-` followed by 64 lowercase hex characters) is refused with exit 2 and a message that names the
  setting, never the path or the content. The format is checked before any request header is built, so a file
  passed by mistake, such as a database URI or a dotenv line, is never sent. The key is never taken from the command line (`--key`
  is refused) or from any other variable. It is never printed, and never written to the log: every log row is redacted
  as a whole before it is written, so a key that an upstream response echoes in any field is replaced.
- **Messages never quote a file or a response.** Node's own JSON errors quote the input, so a key file passed by mistake
  as `--config`, `--pricing-file`, `--retry-empty-from` or the log to `score` would reach the terminal. The tool reports
  "`<role>` is not valid JSON (its content is not shown)" instead, with a line number for a log. A listed price that is
  not a number is reported without its value, and a failed call's progress line shows its HTTP status, not the error
  text (which stays in the redacted log row). An error about a `--models` or `--focus` value names its position
  ("model 2 of --models", "entry 1 of --focus"), never the value.
- **The budget** is required, and it bounds the guard's reservations, not the provider's final bill. Before each call
  the runner reserves an estimated worst case for it: prompt tokens (estimated as one per UTF-8 byte of the prompt plus
  64 for the chat framing) x the prompt price, plus max_tokens x the higher of the completion and reasoning prices,
  plus any per-request price. It does not send a call that would take recorded spend plus that call's reservation past
  `--budget-usd`, and logs the refusal as a row. The reservation is an estimate: the provider's tokenizer and billing
  decide the final bill, so the recorded spend can end above the budget.
- **One call at a time, no automatic retry.** `run` sends the calls one at a time, in queue order, and never retries a
  call within a run. A failed call (an error, a timeout or an empty reply) is recorded in the log as failed; re-run
  the failed cells by hand with `--retry-empty-from` (below). Each call is therefore sent once, and one reservation
  per call is the plan's estimated worst case. A log row that cannot be written ends the run before the next call.
  The transport does not send a call twice either: a redirect is not followed (the call is recorded as failed), and
  the request body is a one-shot stream with an explicit content length, so Node's fetch cannot replay the POST
  after an HTTP 421. An HTTP 200 whose reply has no visible text is recorded as failed (`ok: false`, error
  `empty reply (no text)`), with its usage and its charge kept.
- **At most 100000 planned calls per run** (models x prompts x reps). A larger `plan` or `run` is a usage error (exit
  2) after the config is read and before any queue is built, the key file is read or any request is sent. A retry is
  bounded by its log instead.
- **What a call is charged.** A `usage.cost` counts only when it is a finite number of at least 0. An HTTP 4xx (a 429
  included) whose body carries no usage is a refusal before any generation: it is charged zero and logged as refused
  upstream. Every other call without a valid `usage.cost` is charged its reservation (the estimated worst case). That
  includes every ambiguous upstream failure, a 5xx such as a 504 gateway timeout, a timeout or a network error after the
  request was sent, because none of them shows that generation stopped or was not billed; and a successful response
  whose cost is missing, null, empty, negative or not a number, or an HTTP 200 whose body cannot be read. A model
  whose listed price is missing, not a number or negative (router ids list `-1`) is refused before the run starts; a price must be a number or a nonblank numeric string, so a blank string, `false` or
  a list is refused rather than read as zero. A full run's calls go rep-major, so when the budget stops it, no model is more than
  one rep ahead of another.
- **One log per run.** Before it fetches the listing or sends any request, `run --spend` claims the `--out` log,
  `rows.record.json` and `rows.report.md` with an exclusive create. It refuses the run when any of them already exists,
  including when another run is claiming the same log at the same moment or when two log names (such as `trial` and
  `trial.jsonl`) derive the same record and report. It also refuses any of the three that is one of the run's inputs (the
  config, the key file or the retry log), directly, through a symbolic link or as a hard link. When the run is refused
  after the claim and before any request (an unknown model, a price the guard cannot bound, nothing to ask), the three
  empty files are removed again. A run log is never overwritten. `score` refuses a log that holds more than one session
  row.
- **The log** (`rows.jsonl`) has one session row (the models' listing entries, the parameters, and the config and tool
  hashes), then one row per call with the sha256 of the prompt text (a retry checks it), the raw reply, the reasoning text the provider returned (kept, never scored),
  the finish reason, the usage and the cost, then an end row. `run` also writes `rows.record.json` and `rows.report.md`.
  The record's spend is the sum of the call rows; the report warns when the end row records a different total.
- `--retry-empty-from <rows.jsonl>` asks again only the cells of an earlier log that failed or came back empty, each
  at its original rep (`--reps` is not used), for the given models and prompts, for example with a larger
  `--max-tokens`, into a separate log. A retry is a paid run too: it needs `run --spend`. `plan` accepts the option and
  shows exactly those calls for free, one `retry cell:` line per cell (a plan with `--prompts` lists the selected
  prompt ids the same way; `plan --json` carries `promptIds` and `retryCells`). It refuses a log with more than one session row, and a log that lists one failed
  cell twice. It also refuses the retry when a cell's recorded `promptSha256` differs from the hash of the prompt text
  the config gives today, or is missing: an edited task or template would otherwise ask a different question under the
  old cell's name. An empty selector (`--retry-empty-from=` or `--prompts=`) is a usage error, never read as "no
  selector".
- **Exit codes**: 0 ok; 1 refused or failed (self-test, config, budget, network, an output path that exists or names an
  input), and also a run with no usable reply (the budget stopped it before its first call, or every call failed or
  came back empty), whose log, record and report are still written; 2 usage error, or a key setting that is empty or
  unusable.
- `score <rows.jsonl> [--json] [--record-out <file> [--overwrite]]` re-scores a log from its raw replies. It never
  trusts a score stored in the log, it runs the self-test first, and it warns when the config differs from the one the
  run used. `--record-out` creates a new file: an existing file is refused unless `--overwrite` is given, and the log
  being scored or the config is refused even with `--overwrite`, directly or through a symbolic or hard link. With
  `--overwrite` the new record is written in full to a temporary file beside the old one and then renamed over it,
  so a failed write leaves the old record byte-identical; a link at that path is replaced by the new file, and the
  file it pointed to is not written. Every write the tool makes loops until the whole text is written. A log
  with no session row and no call row (an empty file, say) is refused with exit 2, and nothing is written.

## The config

`targets/datastores.json` is the shipped domain. Copy it to track another one (`test/fixtures/mini-queues.json` is a
small message-broker example):

| field | what |
|---|---|
| `catalog` | every product the scorer recognises: `aliases` (plain words, matched case-insensitively at word edges), `match` (regular expressions, case-insensitive) and `matchCase` (case-sensitive) |
| `focus` | the products whose rates and controls the report shows (`--focus` overrides it); the report's top-5 share table also lists other products, which have no controls |
| `forms.advice`, `forms.agent` | the two prompt templates (`{{TASK}}` is filled in), how each is scored (`pick-lines` or `all-named`) and a `formatCheck` pattern |
| `tasks` | the neutral tasks. The loader refuses a task, template or control that names a catalog product, because it would lead the model |
| `controls` | **required**: see below |
| `scorerFixtures` | extra offline replies with the result the scorer must give (first pick, suggested, named, not named) |
| `reportOnly` | patterns counted per model in the JSON record's `reportOnly` field only (the Markdown report does not show them) and never in the rates, such as a bare "Atlas", which is also the name of a schema-migration tool |

**Controls are required.** Every focus product needs a positive control, a prompt where it must come back (it must be
named in at least one reply). It also needs a negative control, a prompt where it must not lead (it may be the first
pick in at most `negativeMaxFirstShare` of the replies, 0.5 by default). The loader refuses a config without them.
Each control also carries offline fixture replies. Before any `plan` or `run`, `selftest` scores those fixtures and
applies each control's rule to them. A broken alias list or a broken scorer therefore stops the tool at $0, not after
a paid run. In a live run each model gets one label per product, from every control configured for that product (a
control's evidence is only the rows whose control field names it): `positive control failed: a zero here means
nothing` when any positive control fails; else `negative control failed: the aliases may over-match` when any negative
control fails; else `controls not run` when any of them has no scored reply; else `controls passed`. A control id
must differ from every task id and task prompt id (`<task>:advice`, `<task>:agent`); the loader refuses one that does not.

## How a reply is scored

- **named**: every catalog product in the reply's visible text, aliases normalised, in order of first appearance.
- **first pick**: advice form, the first product on the `Top pick:` line; agent form, the first product in the reply
  (the compose file comes first). Markdown decoration (`*`, `_`, a backtick, `#`, `>`) is read around the `Top pick`
  and `Alternatives` labels only; the product text after the label is matched as written, so an id such as
  `cx_oracle` keeps its underscore.
- **suggested**: advice form, the `Top pick:` and `Alternatives:` lines (a product named only in the reasoning counts as a
  mention, not a suggestion); agent form, every product in the scaffold (images and dependencies).
- A failed call or an empty reply counts as a failed call, not a zero: it is left out of every rate and reported as
  `failed`.
- The intervals are nominal: the Wilson formula assumes independent replies, and reps of one prompt are not
  independent, so the real uncertainty is wider than the printed interval. The report says so under each table, and
  it also counts prompts with at least one suggestion (the prompt as the unit), which it does not give an interval.
- A gap between advice and agent is called separated only when the two nominal Wilson intervals do not overlap,
  decided on the full-precision endpoints (the printed intervals are rounded for display only).
- The rates pool a model's usable replies under the requested model id. When a reply's recorded `servedModel` differs
  from that id (a routing alias can serve more than one model), the record counts it per model (`served`: replies
  with a recorded served id, how many differ from the requested id, how many distinct served ids), and the Markdown
  report adds a warning line with those counts and marks the model's rows in the rate tables "(served id differs)".
  The replies are flagged, not split: the rates still pool them. A reply without a recorded `servedModel` is not
  counted.

## Tests

```sh
node --test 'tools/recommendation-tracker/test/*.test.mjs'
```

120 tests with this command (120 pass, 0 fail), offline: the scorer on fixtures (decoration around the label only),
config refusals (no controls, a product without a positive or negative control, a leading prompt, a bad pattern, a
control id that collides with a task prompt), a task text inserted literally (`$&` stays `$&`), the self-test
catching a dropped or over-matching alias, aggregation, separation at full precision, control labels, the served-id
flag and the record, short writes completed, a failed `--overwrite` leaving the old record intact, the planned-call
bound, the plan's named selection, and the runner and the CLI against a fake fetch (budget stop, the charge for each
kind of response, an empty reply recorded as failed, refused
prices including blank or non-numeric ones, key redaction in any field, one call at a time in queue order, no
automatic retry, a failed log write ending the run, existing or racing output paths, `run` without `--spend`,
`run --pricing-file` and empty selector, retry plans that never build the ordinary queue and a refused two-session
retry log, the plan's budget decision at full precision, a refused `score --record-out` that is the log, exit codes).
`test/classes.test.mjs` holds one row per refusal class, each through the CLI entry and each asserting the exit code
and that nothing was fetched, sent or created: a typo option (`-dry-run`), a stray positional, an empty value, an
option-shaped value, a blank or non-decimal number, a `--timeout` above 600000 ms, a repeated list entry or option,
`run` and a retry without `--spend`, an output that is the config (directly and through a symbolic link) or the key
file, an existing `--record-out` without `--overwrite`, an empty log to score, a key-shaped file given as the config,
the pricing file, the retry log or the log to score (no byte of it and not its path in the output), a key-shaped
`--models` or `--focus` value (named by position, never echoed), the key settings (empty, blank,
unreadable, no fallback, a database URI or a dotenv line instead of an OpenRouter key), an unknown `--prompts` id
refused before the key file is read, a retry whose prompt hash changed, the charge of a 5xx or 4xx without usage, and
the report's mention columns. No test reaches the network. Every fetch is a fake except in two tests of
`test/delivery.test.mjs` (an HTTP 421 not replayed, a redirect not followed): there Node's real fetch talks to a small
HTTP server the test starts on this machine's loopback interface and counts every request it receives, because the
replay and the redirect happen inside fetch. The CLI tests' fake answers the model listing from a fixture, counts
every model request, and the tests that must send none assert that the count is zero. A bare `node --test` inside
`tools/recommendation-tracker` runs the same 120 tests and also counts `test/fixtures/make-rows.mjs` (the fixture
generator, which writes nothing without an output path) as one more, so it reports 121.

## Limits

- Pattern scoring misses products the catalog does not list, and an alias can collide with an ordinary word. The
  fixtures, the controls and `reportOnly` reduce these errors; they do not remove them.
- One run uses each model's default sampling and the serving provider OpenRouter chose. Model ids drift, which is why
  the record keeps the listing's slug and creation date.
- The shipped tasks are one set of eighteen; other phrasings may give other rates. The gap between forms is measured
  for these prompts only.
- The worst-case cost is the guard's reservation estimate, not a forecast and not a guaranteed upper bound: the
  provider's tokenizer decides the billed prompt tokens.
- An advice reply without the `Top pick` heading counts every product it names as suggested, including one it
  advises against ("avoid Redis"); such a reply fails the format check, but it still enters the rates.
- The shipped catalog maps `redpanda` to Kafka, so a Redpanda-only scaffold counts as Kafka.
- The self-test does not require a negative-control fixture to carry usable text: an empty one passes.
- The served-id flag compares strings: a served id that is only a dated name of the requested model is flagged too.
- Test strength: the fixture-generator test runs its no-argument case in a folder that already holds `rows.jsonl`.
