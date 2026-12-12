# Check your tool's claim: the claim-check kit

A claim check takes one public claim about one tool (the sentence its maker would put on a website) and checks it on a fixed test set. Before anything runs, we write down the exact claim, the test set, how a result is counted and which result counts as held, refuted or inconclusive. Then we freeze all of it by sha256, run the tool once with no network, and publish a receipt page with the verdict and the hashes. The page also gives the commands to run the check again.

The result covers only the claim and the test set that were frozen. It says nothing about anything else the tool does. A check is not a proof that a tool is good. It is a bounded, pre-registered measurement with a receipt, inside the site's [publication standard](../site/methods/index.html#publication-standard).

The kit is what makes a check cheap. A new check is a data folder, `experiments/<slug>/`, and never a new script.

## The parts

| Part | Where | What it holds |
|---|---|---|
| Pre-registration | `experiments/<slug>/proof.json` + `proof.json.sha256` | Schema `scripts/schemas/odin-claim-check-v1.schema.json`. It holds: the claim and a verbatim quote from its source file; the tool, pinned by version, by its registry integrity (sha512) and by the sha256 of every file in the package; the frozen corpus by sha256; the metric; the thresholds as whole counts; the stop rule; the spend envelope; what the check does not establish; and a written prediction. The pin is a sha256sum line next to the file. |
| Corpus | `experiments/<slug>/corpus.json` | Schema `odin-claim-check-corpus-v1`. Each class is one item the claim lists, quoted word for word. Each case is an input plus the JSON values that count as fixed. It is written before any run. |
| Licence reading | `site/data/claim-checks/tool-terms.json` | What each candidate tool's licence says about benchmarking it and naming it, recorded with the fields of `site/data/provider-terms.json`. It also records how the candidate fared against the selection rules below. |
| Runner | `scripts/claim-check-run.mjs` | It checks the pre-registration and its pin. It checks that the tool folder is exactly the pinned package and that the quote is in the pinned source file. Then it runs every case once, in corpus order, and counts the result against the pre-registered rule. |
| Record | `experiments/<slug>/record.json`, in its own pull request after the run | Schema `odin-claim-check-record-v1`. The `recordHash` is the sha256 of the lab record's canonical JSON (`canonical()` in `scripts/lab-record.mjs`: keys sorted at every depth, no white space, UTF-8) of `{ format, version, check, fixture, command, inputs, result }`. `inputs` are the corpus, the pre-registration, the runner and the tool, each by sha256. Where and when the check ran (runner, machine class, image, network, commit, `ranAt`, `wallSeconds`) sit beside the core and are left out of the hash. So the same run on another machine gives the same hash. |
| Receipt page | `scripts/claim-check-page.mjs`, `site/claim-checks/<slug>/` | It is built only from a record that `recordProblems` accepts. A real tool is named next to its numbers only when its licence reading passes the provider-terms rule (`refusal()` in `scripts/provider-terms.mjs`). While a reading's lab-owner review is open (`founderReview.required` is true), it never passes, whoever made the read. The code does not check who read the licence; once the lab owner clears the review, an agent's read with its sha256 passes. The page goes through the lab kit's page screen (`pageLeaks`), the leak gate's machine patterns (`scanText` in `scripts/leak-gate.mjs`) and the lab bar's no-money rule. The full leak gate, with the protected terms, still reads every built page in the publish workflow. |
| Workflow | `.github/workflows/claim-check.yml` | `pins` runs on every pull request that touches a check and makes no counted run. It checks the pre-registrations, fetches each pinned package with `npm pack`, checks its integrity and its file pin, and pulls the pinned image by digest. Then it runs the kit's fixture in that image with `docker run --network none`. `run` makes the counted run (or a repeat) on `workflow_dispatch` from main only. |

## The order a check goes in

1. **Pick the tool by the rules, before any result is known.** In order: (1) the licence or terms allow benchmarking it and naming it next to a number; (2) it runs on a GitHub-hosted runner with no secret and near-zero spend; (3) its claim can come out refuted, and the pre-registration names the result that refutes it; (4) it is not MongoDB; (5) it matters to people who build AI agents and tools. A check also needs a counted result that is the same on every machine, because otherwise the repeat cannot reproduce the `recordHash`. Every verdict is shown as plainly as a pass, and no outcome is aimed for.
2. **Write the pre-registration and the corpus, and pin them** with `node scripts/claim-check.mjs pin experiments/<slug>/proof.json`. Do not run the tool on the corpus first. If anything was run before the freeze, say so in the record.
3. **Merge it. The merge is the freeze.** The pull request's own CI checks the pins. Nothing counted runs before the merge.
4. **Make the counted run** with `workflow_dispatch` of the claim-check workflow on main. Then make one repeat. Commit the record (the repeat goes in `replicatedOn` or `differedOn`) and the page in a second pull request.
5. **Make the page live** only after a human has read the tool's licence. No code checks that a human read it: the code checks only that the lab owner has cleared the review, so the lab owner clears it only after that human read. The lab owner decides whether a refuted or inconclusive verdict about a named maker goes live before the maker has been told. Telling the maker is outward contact: the lab owner does it, never an agent.

## Run it yourself

From a clone, with Node 22 and Docker:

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
