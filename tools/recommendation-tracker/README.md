# Recommendation tracker

Which tools do models suggest when you ask them for advice, and which do they name when you ask them, as a coding
agent, to set up a project? Nothing is installed or run: the tool reads the reply. This command-line tool asks the same neutral tasks of each model in two forms and counts,
per model release, how often each product in a list comes back.

- **advice**: "Which database would you use for X?", answered as a `Top pick:` line and an `Alternatives:` line;
- **agent**: "You are a coding agent scaffolding a new project for X. Output the docker-compose.yml services and the
  package dependencies you would add." This counts what the setup reply names; no project file is created or checked.

Each model gets a table with Wilson 95% intervals (suggested, first pick, any mention; advice next to agent, and the gap
between them) and a JSON record carrying the model's release identity (listing slug and creation date), the config hash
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
node tools/recommendation-tracker/rectrack.mjs run --dry-run --models <id,id> --reps 3 --max-tokens 6000 --budget-usd 5
node tools/recommendation-tracker/rectrack.mjs run --models <id,id> --reps 3 --max-tokens 6000 --budget-usd 5 \
  --key-file <file holding an OpenRouter key> --out runs/<date>/rows.jsonl
```

- **The key** is read inside the process from `--key-file` or from the file named by `OPENROUTER_KEY_FILE`. It is never
  taken from the command line (`--key` is refused). It is never printed, and never written to the log: every log row is
  redacted as a whole before it is written, so a key that an upstream response echoes in any field is replaced.
- **`--dry-run`** takes no value. `--dry-run=true` (or any `=value`) is refused as a usage error, so a dry run can never
  be read as a paid run. A dry run reads no key and sends no model request.
- **The budget** is required, and it bounds the guard's reservations, not the provider's final bill. Before each call
  the runner reserves an estimated worst case for it: prompt tokens (estimated as one per UTF-8 byte of the prompt plus
  64 for the chat framing) x the prompt price, plus max_tokens x the higher of the completion and reasoning prices,
  plus any per-request price. It does not send a call that would take recorded spend plus open reservations past
  `--budget-usd`, and logs the refusal as a row. The reservation is an estimate: the provider's tokenizer and billing
  decide the final bill, so the recorded spend can end above the budget.
- **What a call is charged.** A `usage.cost` counts only when it is a finite number of at least 0. An upstream HTTP
  error (a status outside 2xx) whose body carries no usage is charged zero and logged as refused upstream. Every other
  attempt without a valid `usage.cost` is charged its reservation (the estimated worst case), for example a successful
  response whose cost is missing, null, empty, negative or not a number, an HTTP 200 whose body cannot be read, a timeout or a
  network error. Every attempt of a retried call is charged, and a retry is sent only when its own
  worst case fits the budget on top of everything spent and every reservation still held, including its own call's. A model whose listed price is missing, not a number or negative (router ids list `-1`) is
  refused before the run starts. A full run's calls go rep-major, so when the budget stops it, no model is more than
  one rep ahead of another.
- **One log per run.** Before any model request, `run` claims the `--out` log, `rows.record.json` and `rows.report.md` with
  an exclusive create. It refuses the run when any of them already exists, including when another run is claiming the
  same log at the same moment or when two log names (such as `trial` and `trial.jsonl`) derive the same record and
  report. `score` refuses a log that holds more than one session row.
- **The log** (`rows.jsonl`) has one session row (the models' listing entries, the parameters, and the config and tool
  hashes), then one row per call with the raw reply, the reasoning text the provider returned (kept, never scored),
  the finish reason, the usage and the cost, then an end row. `run` also writes `rows.record.json` and `rows.report.md`.
  The record's spend is the sum of the call rows; the report warns when the end row records a different total.
- `--retry-empty-from <rows.jsonl>` asks again only the cells of an earlier log that failed or came back empty, each
  at its original rep (`--reps` is not used), for the given models and prompts, for example with a larger
  `--max-tokens`, into a separate log. `plan` and `run --dry-run` accept it too and show exactly those calls.
- **Exit codes**: 0 ok; 1 refused or failed (self-test, config, budget, network, an output path that exists), and also
  a run with no usable reply (the budget stopped it before its first call, or every call failed or came back empty),
  whose log, record and report are still written; 2 usage error.
- `score <rows.jsonl> [--json] [--record-out <file>]` re-scores a log from its raw replies. It never trusts a score
  stored in the log, it runs the self-test first, and it warns when the config differs from the one the run used.

## The config

`targets/datastores.json` is the shipped domain. Copy it to track another one (`test/fixtures/mini-queues.json` is a
small message-broker example):

| field | what |
|---|---|
| `catalog` | every product the scorer recognises: `aliases` (plain words, matched case-insensitively at word edges), `match` (regular expressions, case-insensitive) and `matchCase` (case-sensitive) |
| `focus` | the products whose rates the report shows (`--focus` overrides it) |
| `forms.advice`, `forms.agent` | the two prompt templates (`{{TASK}}` is filled in), how each is scored (`pick-lines` or `all-named`) and a `formatCheck` pattern |
| `tasks` | the neutral tasks. The loader refuses a task, template or control that names a catalog product, because it would lead the model |
| `controls` | **required**: see below |
| `scorerFixtures` | extra offline replies with the result the scorer must give (first pick, suggested, named, not named) |
| `reportOnly` | patterns reported beside the table and never counted, such as a bare "Atlas", which is also the name of a schema-migration tool |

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
  (the compose file comes first).
- **suggested**: advice form, the `Top pick:` and `Alternatives:` lines (a product named only in the reasoning counts as a
  mention, not a suggestion); agent form, every product in the scaffold (images and dependencies).
- A failed call or an empty reply counts as a failed call, not a zero: it is left out of every rate and reported as
  `failed`.
- Reps of one prompt are not independent, so the report also counts prompts with at least one suggestion.
- A gap between advice and agent is called separated only when the two Wilson intervals do not overlap.

## Tests

```sh
node --test 'tools/recommendation-tracker/test/*.test.mjs'
```

73 tests with this command, offline: the scorer on fixtures, config refusals (no controls, a product without a
positive or negative control, a leading prompt, a bad pattern, a control id that collides with a task prompt), the
self-test catching a dropped or over-matching alias, aggregation, control labels and the record, and the runner and
the CLI against a fake fetch (budget stop, the charge for each kind of response, refused prices, key redaction in any
field, retries, existing or racing output paths, a refused `--dry-run=value` and `run --pricing-file`, retry plans, exit
codes). No test reaches the network: every fetch is a fake. The CLI tests' fake answers the model listing from a
fixture, counts every model request, and the tests that must send none assert that the count is zero. A bare `node --test` inside `tools/recommendation-tracker` runs the same tests; it
also lists `test/fixtures/make-rows.mjs` (the fixture generator), which writes nothing without an output path.

## Limits

- Pattern scoring misses products the catalog does not list, and an alias can collide with an ordinary word. The
  fixtures, the controls and `reportOnly` reduce these errors; they do not remove them.
- One run uses each model's default sampling and the serving provider OpenRouter chose. Model ids drift, which is why
  the record keeps the listing's slug and creation date.
- The shipped tasks are one set of eighteen; other phrasings may give other rates. The gap between forms is measured
  for these prompts only.
- The worst-case cost is the guard's reservation estimate, not a forecast and not a guaranteed upper bound: the
  provider's tokenizer decides the billed prompt tokens.
