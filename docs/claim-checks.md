# Check your tool's claim: the claim-check kit

A claim check takes one public claim about one tool (the sentence its maker would put on a website) and checks it on a fixed test set. Before anything runs, we write down the exact claim, the test set, how a result is counted and which result counts as held, refuted or inconclusive. Then we freeze all of it by sha256, run the tool once with no network, and publish a receipt page with the verdict and the hashes. The page also gives the commands to run the check again.

The result covers only the claim and the test set that were frozen. It says nothing about anything else the tool does. A check is not a proof that a tool is good. It is a bounded, pre-registered measurement with a receipt, inside the site's [publication standard](../site/methods/index.html#publication-standard).

The kit is what makes a check cheap. A new check is a data folder, `experiments/<slug>/`, and never a new script.

## The parts

| Part | Where | What it holds |
|---|---|---|
| Pre-registration | `experiments/<slug>/proof.json` + `proof.json.sha256` | Schema `scripts/schemas/odin-claim-check-v1.schema.json`. It holds: the claim and a verbatim quote from its source file; the tool, pinned by version, by its registry integrity (sha512) and by the sha256 of every file in the package (a package with a `node_modules` folder, that is with bundled dependencies, is refused in kit v1); its licence reading by name (`termsRef`, which must exist in `tool-terms.json`); the frozen corpus by sha256; the metric; the thresholds as whole counts; the stop rule; the spend envelope; what the check does not establish; and a written prediction. The pin is a sha256sum line next to the file. `pin` never overwrites an existing pin: after the merge, a change needs a dated amendment record (see [Amendments](#amendments)). |
| Corpus | `experiments/<slug>/corpus.json` | Schema `odin-claim-check-corpus-v1`. Each class is one item the claim lists, quoted word for word. Each case is an input plus the JSON values that count as fixed. It is written before any run. |
| Licence reading | `site/data/claim-checks/tool-terms.json` | What each candidate tool's licence says about benchmarking it and naming it, recorded with the fields of `site/data/provider-terms.json`, plus the package and version it is about, and `textFile`: which file was read, `{ "in": "package", "path": … }` for a file inside the published package or `{ "in": "repository", "path": … }` for a file of this repository, with `textSha256` its sha256. For a file in the package, the pull request's CI fetches the pinned package and compares that file's sha256 with `textSha256`. A quote holds only words from the text that was read, after a label that says when it is an excerpt; what the reader made of it is a separate `reading`. It also records how the candidate fared against the selection rules below. |
| Runner | `scripts/claim-check-run.mjs` | It checks the pre-registration and its pin. It checks that the tool folder is exactly the pinned package (its file pin, and a `package.json` that is an object with the pinned name and version) and that the quote is in the pinned source file; the pull request's own CI makes the same tool checks on the fetched package before the merge. `--reproduce` refuses to start when the runner files in the checkout are not the ones committed at HEAD, then starts the container with `containerArgs`: the pinned image, `--network none`, the repository and the tool read-only. In the container it runs every case once, in corpus order, and counts the result against the pre-registered rule. |
| Record | `experiments/<slug>/record.json`, in its own pull request after the run | Schema `odin-claim-check-record-v1`. The `recordHash` is the sha256 of the lab record's canonical JSON (`canonical()` in `scripts/lab-record.mjs`: keys sorted at every depth, no white space, UTF-8) of `{ format, version, check, fixture, command, inputs, result }`. `inputs` are the corpus, the pre-registration, the runner and the tool, each by sha256. The runner is every file named in `scripts/claim-check-runner-files.json`: every module the runner imports, every data file those modules read as they load, the claim-check schemas and that list itself. A record's runner input is checked against the list and the files as they were at the record's commit, read from the commit's own objects (never the working tree, also when the commit is the checkout's HEAD), so a later change to the list neither invalidates an older record nor validates one, and an uncommitted change is never attributed to a commit. `result` holds one outcome per corpus case (its id, whether it was fixed, the sha256 of the output), and `recordProblems` derives every count and the verdict from those outcomes and the corpus classes, so the counts cannot be restated. Where and when the check ran (runner, machine class, image, network, commit, the workflow run's id and attempt, `ranAt`, `wallSeconds`) sit beside the core and are left out of the hash. A repeat is told apart from the counted run by its run id and attempt, not by its machine class. For a counted record of a real tool, the record's own runner, machine class, image and network fields must be the ones the pre-registration names (the hosted runner class, the pinned image, the network), and the GitHub run it names must be one (`provenanceProblems`, over the runs `fetchRuns` reads from the GitHub API): a run of `.github/workflows/claim-check.yml` in this repository, started by `workflow_dispatch` on main at the record's commit, completed with success, with `ranAt` inside it; every listed repeat must be such a run too. What that does not check, exactly: it trusts GitHub's answer about the run; it does not compare the record's bytes with the record the run kept as its artifact (reading an artifact needs a token), and the API does not show which check the dispatch named. That the record is what such a run computes is what anyone's `--reproduce` checks, by the recordHash. Because nothing about the machine is in the hash, a run that computes the same thing gives the same hash; whether a real tool does is what the repeat run tests. |
| Receipt page | `scripts/claim-check-page.mjs`, `site/claim-checks/<slug>/index.html` (nothing else in that folder) | It checks the pre-registration again, with its pin and the sha256 of the corpus bytes, and is built only from a record that `recordProblems` accepts as a counted run and, for a real tool, whose GitHub run `provenanceProblems` accepts (the CLI reads it from the GitHub API). A real tool is named next to its numbers only when its licence reading is about that package and version, passes the provider-terms rule (`refusal()` in `scripts/provider-terms.mjs`), and read a file of the pinned package whose sha256 there is the reading's `textSha256` (the CLI fetches the pinned package to compare; a reading of this repository's own record, or of other text, authorises nothing). While a reading's lab-owner review is open (`founderReview.required` is true), it never passes, whoever made the read. With the review cleared, a read passes only when `readBy` is `human`, or `agent-browser-verbatim` with the text's sha256; an agent read of a local file or a second-hand read never passes. The code cannot verify that a read marked `human` was made by a human. A committed page must be byte for byte the page its record builds: the workflow's record step rebuilds it and compares. The page goes through the lab kit's page screen (`pageLeaks`), the leak gate's machine patterns (`scanText` in `scripts/leak-gate.mjs`) and the lab bar's no-money rule. The full leak gate, with the protected terms, still reads every built page in the publish workflow. |
| Workflow | `.github/workflows/claim-check.yml` | `pins` runs on every pull request that touches a check, a record or a page, and makes no counted run. It checks the pre-registrations, and that every folder under `site/claim-checks/` is a check with a committed record (`node scripts/claim-check.mjs check`); on a pull request it refuses a change to a merged check's pre-registration, pin or corpus that comes without a valid amendment record naming it (`node scripts/claim-check.mjs frozen`); for every committed record (`node scripts/claim-check.mjs record`) it checks the record as a counted run, reads its run and listed repeats from the GitHub API and checks them, and rebuilds its committed page, if any, and compares it byte for byte; it fetches each pinned package with `npm pack` and checks its integrity, its file pin, its name and version and the quoted claim, and, when the check's licence reading read a file of the package, that file's sha256; and it pulls the pinned image by digest. Then it runs the kit's fixture in that image with `docker run --network none`. `run` makes the counted run (or a repeat) of a real check on `workflow_dispatch` from main only, and refuses the fixture slug (the fixture runs only in `pins`). On the runner host, with the network, it fetches the pinned package again with `npm pack` and docker pulls the pinned image if the host lacks it; only the cases run without the network. The record names that workflow run's id and attempt. |

## The order a check goes in

1. **Pick the tool by the rules, before any result is known.** In order: (1) the licence or terms allow benchmarking it and naming it next to a number; (2) it runs on a GitHub-hosted runner with no secret and near-zero spend; (3) its claim can come out refuted, and the pre-registration names the result that refutes it; (4) it is not MongoDB; (5) it matters to people who build AI agents and tools. A check also needs a counted result that is the same on every machine, because otherwise the repeat cannot reproduce the `recordHash`. Every verdict is shown as plainly as a pass, and no outcome is aimed for.
2. **Write the pre-registration and the corpus, and pin them** with `node scripts/claim-check.mjs pin experiments/<slug>/proof.json`. To pin again before the merge, delete `proof.json.sha256` first: `pin` never overwrites one. Do not run the tool on the corpus first. If anything was run before the freeze, say so in the record.
3. **Merge it. The merge is the freeze.** The pull request's own CI checks the pins. Nothing counted runs before the merge. After it, the workflow refuses a change to the pre-registration, its pin or its corpus unless the same pull request commits a valid amendment record that names the changed files, and `pin` then needs `--amendment <that record>`, whose `Changes` line names `proof.json.sha256`.
4. **Make the counted run** with `workflow_dispatch` of the claim-check workflow on main. Then make one repeat. Commit the record (the repeat goes in `replicatedOn` or `differedOn`) and the page in a second pull request.
5. **Make the page live** only after a human has read the tool's licence. The code checks that the lab owner has cleared the review and that the reading is marked `human` (or is an agent's verbatim browser read with the text's sha256), but it cannot verify that a read marked `human` was made by a human, so the lab owner clears the review only after that human read. The lab owner decides whether a refuted or inconclusive verdict about a named maker goes live before the maker has been told. Telling the maker is outward contact: the lab owner does it, never an agent.

The stop rule (at most two restarts, then inconclusive) and the first-counted-run rule are operator rules. The workflow does not enforce either rule or track attempts for these purposes. A completed repeat can succeed while reporting a different hash; disagreement is recorded in `differedOn`.

## Amendments

After the merge, the pre-registration, its pin and its corpus change only with an amendment record, committed in the same pull request as the change, in `experiments/<slug>/amendments/YYYY-MM-DD-<what>.md`:

```md
# Amendment: <what changed, in a few words>

Check: <slug>
Date: YYYY-MM-DD
Changes: proof.json, proof.json.sha256, corpus.json
Why: <why the change is needed, in at least 40 characters>
```

`node scripts/claim-check.mjs frozen` (`amendmentProblems` in `scripts/claim-check.mjs`) refuses the change unless every changed frozen file is named in the `Changes` line of a valid record. A valid record has a real date in its name, not after today and not before the day the check's pin entered main's first-parent history; a `# ` title; each of the four lines exactly once; `Check` the check's slug; `Date` the date in its name; `Changes` frozen files only. A record that is not committed does not count, a file in the folder that is not a valid record is refused, and a merged amendment record is never changed or removed.

## Run it yourself

For a historical record, first save its `commit.sha` and expected `recordHash` from the receipt or from the record at the later revision that committed it. Keep those values outside the checkout: the runner revision can predate the record itself. With a complete clone, Node 22 and Docker:

```sh
git show <record-revision>:experiments/<slug>/record.json
# Save commit.sha as <runner-revision> and recordHash as the expected hash.
git switch --detach <runner-revision>
node scripts/claim-check-run.mjs --reproduce <slug> --out repeat.json
```

Compare the printed hash with the saved expected hash, even if this historical checkout contains no record. Keep the runner revision fixed: later runner changes change the hash even with identical tool outputs.

For the fixture in the selected checkout:

```sh
pnpm install --frozen-lockfile
node scripts/claim-check-run.mjs --reproduce fixture-stub
node scripts/claim-check.mjs check experiments/*/proof.json
```

`--reproduce <slug>` fetches the pinned package. The fixture needs no fetch. The command checks the package and runs the cases in the pinned image with no network. It prints the `recordHash` and, when a record is committed, compares it with that record.

## What the kit does not do (yet)

- **Checks that call a model.** Kit v1 refuses a spend envelope with model calls. Such a check needs its own spend ledger and a new kit version.
- **Prospects' own tools.** This repository is public. A prospect's private tool, samples or keys never enter it. A closed-door check runs in a private repository that consumes this kit pinned by commit. Only a screened record, published with the prospect's consent, comes back here.
- **Metrics other than one.** v1 has one metric, `parses-to-an-accepted-value`. A new metric is added in review, with its own tests.

The zero model-call field records the declared envelope. Network isolation is execution evidence about connectivity; it does not measure local model inference.
