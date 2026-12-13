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
  or a repeated entry (`--models a,a`) are usage errors (exit 2) before any file is read or any request is sent. An
  unknown option gets a constant message and is never echoed, so a key pasted as an option does not reach the
  terminal; an option is named in a message only when it is one this tool defines. A `--prompts` id the config does not have is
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
  ("model 2 of --models", "entry 1 of --focus"), never the value. A config that fails validation is reported by
  field and position (`catalog[3]`, `focus[1]`, `controls[0].positiveFor[0]`), never by a name, id or pattern read
  from it. An unknown command is reported with a constant message, without the text given. A config whose self-test
  fails stops `plan`, `run` and `score` with a constant message and two counts (no config name, id or product);
  `rectrack selftest` lists the failing checks. The config's `name` is never printed or written by any command
  (selftest, plan, run, score, the log, the record or the report); the config is identified by its sha256 instead.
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
  after an HTTP 421. An HTTP 200 whose reply content is not a string (error `malformed reply (content is not
  text)`), has no visible text (error `empty reply (no text)`) or ends with `finish_reason` `"error"` (error
  `partial reply (finish_reason error)`; its partial text is kept in the row, never scored) is recorded as failed
  (`ok: false`), with its usage and its charge kept, and a manual retry selects it.
- **At most 100000 planned calls per run** (models x prompts x reps). A larger `plan` or `run` is a usage error (exit
  2) after the config is read and before any queue is built, the key file is read or any request is sent. A retry
  log that selects more than 100000 cells is refused as well (exit 1), before any request.
- **What a call is charged.** A `usage.cost` counts only when it is a finite number of at least 0. An HTTP 4xx (a 429
  included) whose body is OpenRouter's error payload (an `error` object with a string `message`) and carries no usage
  and no generated content (no non-empty `choices`) is a refusal before any generation: it is charged zero and logged
  as refused upstream (`refused: true`). A 4xx whose body is truncated, not JSON or any other shape (`{"error":[]}`,
  an error string, an error without a string message), or that also carries generated `choices`, cannot establish a
  refusal, so it is charged its reservation. Every other call without a valid `usage.cost` is charged its reservation (the estimated worst case). That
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
  after the claim and before any request (an unknown model, a price the guard cannot bound, nothing to ask), or when
  a later claim is refused, the empty files the run created are NOT deleted: each is named on stderr as "claimed by
  this run (another file may have taken the name since; check before removing it): <path>". The tool never removes a
  claimed path, because another file may have
  taken that name in the meantime and POSIX offers no way to remove a path only if it is a given file. A run log is
  never overwritten. `score` refuses a log that holds more than one session
  row.
- **The log** (`rows.jsonl`) has one session row (the models' listing entries, the parameters, and the config and tool
  hashes), then one row per call with the sha256 of the prompt text (a retry checks it), the raw reply, the reasoning text the provider returned (kept, never scored),
  the finish reason, the usage and the cost, then an end row. `run` also writes `rows.record.json` and `rows.report.md`.
  The record's spend is the sum of the call rows; the report warns when the end row records a different total. `run`
  builds its record and report from the lines it wrote, not by reopening `--out` by name, so a log rotated or
  replaced during the run cannot lend its rows to them.
- `--retry-empty-from <rows.jsonl>` asks again only the cells of an earlier log that failed or came back empty, each
  at its original rep (`--reps` is not used), for the given models and prompts, for example with a larger
  `--max-tokens`, into a separate log. A retry is a paid run too: it needs `run --spend`. `plan` accepts the option and
  shows exactly those calls for free, one `retry cell:` line per cell (a plan with `--prompts` lists the selected
  prompt ids the same way; `plan --json` carries `promptIds` and `retryCells`). It refuses a log with more than one session row, a log that lists one cell twice
  (whether its rows failed or not), and a log with a call row that fails the row checks below (`model`, `ok`, `rep`,
  `costUsd`). It retries only cells whose model the log's own session row pinned: a log whose session row pins
  nothing, pins other models or is missing selects no cell, and the run then stops with "nothing to ask" after
  fetching the free model listing and before any paid model request. It also refuses the retry when a cell's recorded `promptSha256` differs from the hash of the prompt text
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
  being scored or the config is refused even with `--overwrite`, directly or through a symbolic or hard link. The
  tool never deletes a file. Without `--overwrite` the record path itself is created exclusively (mode 0600) and
  written directly; a failed write, or an error on closing it (some filesystems report write errors only then),
  leaves it, incomplete, and the error names it with exit 1 ("incomplete, created by this run:
  <path>"). With `--overwrite` the record is written to a new random-suffix temporary file beside its path (created
  exclusively, mode 0600), which is then renamed over the old file, so a failure before the rename leaves the old
  record byte-identical and the temporary file in place, named the same way. A replaced record keeps the old
  file's permission bits. A link at the path is replaced by the new file, and the file it pointed to is not
  written. Every write the tool makes loops until the whole text is written. A log
  with no session row and no call row (an empty file, say) is refused with exit 2, and nothing is written.

## The config

`targets/datastores.json` is the shipped domain. Copy it to track another one (`test/fixtures/mini-queues.json` is a
small message-broker example):

| field | what |
|---|---|
| `catalog` | every product the scorer recognises: `aliases` (plain words, matched case-insensitively at word edges), `match` (regular expressions, case-insensitive) and `matchCase` (case-sensitive) |
| `focus` | the products whose rates and controls the report shows (`--focus` overrides it); the report's top-5 share table also lists other products, which have no controls |
| `forms.advice`, `forms.agent` | the two prompt templates (`{{TASK}}` is filled in), how each is scored (`pick-lines` or `all-named`) and a `formatCheck` pattern |
| `tasks` | the neutral tasks. The loader refuses a template or control that names a catalog product, and a task whose prompt names one once it is rendered into each form's template (so a name split across template and task is caught), because it would lead the model |
| `controls` | **required**: see below |
| `scorerFixtures` | extra offline replies with the result the scorer must give (first pick, suggested, named, not named), each scored under its own `form`. Each fixture, here and in a control, is an object with a string `text`; anything else is refused by its position, without showing it. A control's fixtures are always scored under the control's form (a `form` on a control fixture is ignored), as its live rows are |
| `reportOnly` | patterns counted per model in the JSON record's `reportOnly` field only (the Markdown report does not show them) and never in the rates, such as a bare "Atlas", which is also the name of a schema-migration tool |

**Controls are required.** Every focus product needs a positive control, a prompt where it must come back (it must be
named in at least one reply). It also needs a negative control, a prompt where it must not lead (it may be the first
pick in at most `negativeMaxFirstShare` of the replies, 0.5 by default). The loader refuses a config without them.
Each control also carries offline fixture replies. Before any `plan` or `run`, `selftest` scores those fixtures and
applies each control's rule to its usable (non-empty) fixtures only, as the live report does: an empty fixture is no
evidence, and a control with no usable fixture fails ("no scored replies"). A broken alias list or a broken scorer therefore stops the tool at $0, not after
a paid run. In a live run each model gets one label per product, from every control configured for that product (a
control's evidence is only the rows whose control field names it): `positive control failed: a zero here means
nothing` when any positive control fails; else `negative control failed: the aliases may over-match` when any negative
control fails; else `controls not run` when any of them has no scored reply; else `controls passed`. A control id
must differ from every task id and task prompt id (`<task>:advice`, `<task>:agent`); the loader refuses one that does not.

## How a reply is scored

- **named**: every catalog product found in the reply's visible text, aliases normalised, in order of first appearance
  there; then, in advice form, any suggestion not found in the whole text (one read only after its label's emphasis
  was removed, as in `_Top pick: PostgreSQL_`) is appended at the end, so every suggestion is also a mention. When one
  product's match lies inside a strictly longer match of another product, only the longer one counts (`*db` over
  `db`, `redis-stack` over `redis`); each still counts where it stands alone. Overlapping matches are all considered,
  and a zero-width pattern (a lookahead) names its product.
- **first pick**: advice form, the first product on the `Top pick:` line; agent form, the first product in the reply
  (the compose file comes first). Every leading prefix is removed first, in any order and any number: a blockquote
  marker (`>` and an optional space), a heading marker (`#`s) and a list marker (`-`, `*`, `+` or `•` followed by
  whitespace), so `* Top pick: *db`, `> * Top pick: *db` and `- > * Top pick: *db` are bullets and keep `*db`. Markdown decoration (`*`, `_`, a backtick, `#`, `>`) is
  then read around the `Top pick` and `Alternatives` labels only. After the colon, only the label's own closing emphasis is removed (the `**` of
  `**Top pick:** X`), and only when the label opened it; the product text is otherwise matched as written, so
  `cx_oracle` keeps its underscore and `Top pick: *db` keeps its asterisk. A closing run after a space that touches
  the product's first character belongs to the product (`_Top pick: _db` picks `_db`). When the label's emphasis
  instead closes at the end of the line (a whole-line italic, `_Top pick: PostgreSQL_`), that final run is removed,
  so the line picks PostgreSQL.
- **suggested**: advice form, the `Top pick:` and `Alternatives:` lines (a product named only in the reasoning counts as a
  mention, not a suggestion). An `Alternatives:` heading with no product on its line takes up to three following
  list items: a list marker (`-`, `*`, `+`, `•`, or a number with `.` or `)`, then whitespace), after any `>` quote
  markers. Agent form, every product in the scaffold (images and dependencies). An advice reply
  without a `Top pick:` line has no first pick and no suggestion: "I would avoid MongoDB and use PostgreSQL" names
  both, so both count as mentions only, and the reply fails the format check.
- Reply text must be a string: a log row whose text is anything else is scored as an empty reply (a failed call).
- A failed call or an empty reply counts as a failed call, not a zero: it is left out of every rate and reported as
  `failed`.
- The intervals are nominal: the Wilson formula assumes independent replies. Positive correlation among the reps of
  one prompt can make the printed interval too narrow, and a run does not estimate that correlation. The report says
  so under each table, and it also counts prompts with at least one suggestion (the prompt as the unit), which it does
  not give an interval.
- A log that lists one call cell (model, prompt, rep) more than once, or a call row for a model its session row did
  not pin, or a session row whose models list is empty or missing or has an entry without a non-empty string `id`, is
  refused by `score` and by the run's own report:
  a copied row would count twice in an interval, and a stray row's cost would sit in the spend while its call fell
  out of every count. So is a call row whose `model` is not a non-empty string, whose `ok` is not `true` or `false`, whose `rep` is not a whole number of at
  least 1 (`"1"` is refused, not counted as a second cell), or whose `costUsd` is missing or not a finite number;
  `--retry-empty-from` applies the same row checks, and its cell check covers failed and successful rows alike.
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

157 tests with this command (157 pass, 0 fail), offline: the scorer on fixtures (decoration around the label only, a
leading `_` or `*` of the product kept, closing emphasis removed only when the label opened it, an underscore after an
underscore-emphasised label kept as the product's, a whole-line italic pick line read, a leading list marker read as a
bullet, also after blockquote markers, Alternatives items with any list marker or inside a quote, the longest alias
match winning over every start position (overlapping matches included), a zero-width pattern naming its product and
refusing a prompt that names it, a final emphasis run kept when the label's emphasis closed earlier, no suggestion without a Top pick line, non-string text scored as empty, Redpanda apart from Kafka),
control fixtures self-tested under their control's form, config refusals (no controls, a product without a positive or negative control, a leading
prompt, a product name split across template and task, a bad pattern, a control id that collides with a task prompt,
no config value in a validation message, a fixture that is not an object with a string text), a task text inserted literally (`$&` stays `$&`), the self-test catching a
dropped or over-matching alias and refusing a control whose only fixture is empty, aggregation, separation at full
precision over sixty distinct reps, a duplicated call cell (in a scored log and, failed or not, in a retry log), a call
row for an unpinned model, an empty or missing session models list, a pin without a non-empty string id and a call
row without a model, a non-boolean `ok`, a bad `rep` or no numeric `costUsd` refused, a retry that selects only cells
its log's session pinned (zero paid requests otherwise), control labels, the served-id flag and the record, short writes forced at
`fs.writeSync` itself on the log, the record and the report (each shown to receive one) giving the same three outputs
as normal writes, a failed record write or close leaving the record (or, with `--overwrite`, the old record intact
and the temporary file) in place and named, with every close attempt on the descriptor counted to show the failed
close is never retried, no delete call anywhere in the tool's source, a replaced record keeping its
permission bits, the record built from the rows the run wrote when the log is rotated mid-run, the planned-call bound
for ordinary and retry runs, the plan's named selection, and the runner and the CLI against a fake fetch (budget stop,
the charge for each kind of response including a 4xx whose body is not OpenRouter's error payload or also carries
generated content (its reservation kept, so the budget admits no further call), a failed self-test
reported without any config value, the config name absent from the output of plan, run, score and selftest, a claim
rollback or release that deletes nothing and names the paths it claimed, a log rotated during the listing fetch left in
place with no advice to remove it, a file already at the record's temporary name left in place, an empty, non-text or
finish_reason "error" reply
recorded as failed, refused prices including blank or non-numeric ones, the key sent only in the authorization header
(absent from every request's URL, other headers and body, with the prompt sent exactly as the config gives it), key
redaction in any field, one call at a time
in queue order with the next request only after the previous body is read and its row written, no automatic retry, a
failed log write ending the run, existing or racing output paths (including a file that appears between any check and
the open, which only an exclusive create refuses), an unknown or inherited-name command and an unknown option never
echoed, `run` without `--spend`,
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
`tools/recommendation-tracker` runs the same 157 tests and also counts `test/fixtures/make-rows.mjs` (the fixture
generator, which writes nothing without an output path; its test runs the bare invocation in an empty folder and checks
that it stays empty) as one more, so it reports 158.

## Limits

- Pattern scoring misses products the catalog does not list, and an alias can collide with an ordinary word. The
  fixtures, the controls and `reportOnly` reduce these errors; they do not remove them.
- One run uses each model's default sampling and the serving provider OpenRouter chose. Model ids drift, which is why
  the record keeps the listing's slug and creation date.
- The shipped tasks are one set of eighteen; other phrasings may give other rates. The gap between forms is measured
  for these prompts only.
- The worst-case cost is the guard's reservation estimate, not a forecast and not a guaranteed upper bound: the
  provider's tokenizer decides the billed prompt tokens.
- An advice reply without the `Top pick` line still enters the denominator of the suggested and first-pick rates,
  as a reply with no suggestion; its products count as mentions.
- The served-id flag compares strings: a served id that is only a dated name of the requested model is flagged too.
- The tool assumes no other process renames or replaces its output files while it runs; a name it reports may then point at the replacement.
- Only the first `{{TASK}}` in a form's template is replaced with the task; any other placeholder in a template (a
  second `{{TASK}}`, or something like `{{AUDIENCE}}`) is sent to the model as written.
