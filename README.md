# Odin R&D

[Enter the software factory](https://odin-labs-ai.github.io/odin-rnd/).

A public workshop for Odin's research: open-source tools, reproducible experiments and field notes that connect engineering work to its meaning. The factory drawing is a conceptual assembly; its stations lead into real projects and evidence.

## Odin Labs R&D is open

Twelve labs and 21 experiments testing AI models, agent tools and vendors. Pre-registered experiments state their question before counted runs; exploratory studies are labelled separately. Results are published whatever they show, and a refuted claim stays refuted.

- Site: https://odin-labs-ai.github.io/odin-rnd/
- Labs: https://odin-labs-ai.github.io/odin-rnd/labs/
- All experiments: https://odin-labs-ai.github.io/odin-rnd/experiments/
- Newest result: [Lab 03, failover: kill the database mid-session, does anyone notice?](https://odin-labs-ai.github.io/odin-rnd/labs/failover/) ([EXP 021 results](https://odin-labs-ai.github.io/odin-rnd/journal/failover-results.html))
- Method: https://odin-labs-ai.github.io/odin-rnd/methods/
- Record checks for Labs 05, 06, 08 and 13: each published run, with its runner, commit and record hash: https://odin-labs-ai.github.io/odin-rnd/labs/runs/
- Launch announcement and discussion: https://github.com/odin-labs-ai/odin-rnd/discussions/227
- Propose an experiment: https://github.com/odin-labs-ai/odin-rnd/issues/new?template=experiment.yml

## Explore

- [Factory floor and blueprint view](https://odin-labs-ai.github.io/odin-rnd/)
- [The public test bench](https://odin-labs-ai.github.io/odin-rnd/#experiments)
- [Public experiment runs](https://github.com/odin-labs-ai/odin-rnd/actions/workflows/publish.yml)
- [Field notes](https://odin-labs-ai.github.io/odin-rnd/#journal)
- [Work with Odin](https://odin-labs-ai.github.io/odin-rnd/work-with-us/)
- [Propose an experiment](https://github.com/odin-labs-ai/odin-rnd/issues/new?template=experiment.yml)

Working documents: [company readiness](docs/company-readiness.md), [pilot delivery runbook](docs/pilot-delivery-runbook.md), [pilot charter](site/resources/pilot-charter.md) and [evaluation report](site/resources/evaluation-report.md). These are plans and blank templates, not completed engagements.

## Run locally

Requires git, Node 22, JDK 21 (set `JAVA_HOME` to that JDK) and pnpm 10.11.1. Clone the repository; a ZIP download will not build, because the build scripts read git metadata. Each command below is on its own line, so the block also pastes into Windows PowerShell 5.1, which has no `&&`.

The block installs pnpm with `npm install --global pnpm@10.11.1`, which is what CI uses. `corepack enable` (Node 22 ships corepack) also provides the pnpm version pinned in `package.json`, but on Windows it writes into the Node install folder, so it needs an elevated shell (Run as administrator); in a normal shell it fails with EPERM.

The clone line turns off `core.autocrlf`. The build checks sha256 pins against the exact committed bytes, and a Windows checkout with CRLF line endings fails those checks; on Linux and macOS the setting is already off. If you cloned before `.gitattributes` was added, run these two commands once to check the files out again:

```sh
git rm --cached -r .
git reset --hard
```

Then:

```sh
git -c core.autocrlf=false clone https://github.com/odin-labs-ai/odin-rnd
cd odin-rnd
npm install --global pnpm@10.11.1
pnpm install --frozen-lockfile --ignore-scripts
pnpm experiment
node scripts/run-roi-demos.mjs
pnpm test
pnpm build
pnpm check
pnpm serve
```

Open `http://127.0.0.1:4173/odin-rnd/`. The development server mirrors the GitHub Pages project prefix.

CI builds and tests on Linux (ubuntu-latest). A Windows job checks path handling only; macOS is not tested.

`pnpm test` (`node --test scripts/*.test.mjs`) also needs Python 3 on `PATH` as `python3`, and `bash` 4.4 or later (for `mapfile -d`, which one of the test files uses to exercise the CI step verbatim); several tests call them directly. The test suite needs a POSIX system (Linux, or macOS, which CI does not test): some tests use `#!/bin/sh` stub binaries, `chmod` and `tar`. On Windows, run `pnpm test` inside WSL, or skip it and run the other steps. A record's own `experiments/<slug>/analyse.test.mjs`, if it has one, is outside that glob; CI runs those separately (the `experiment tests` job). Locally, in bash: `(set -f; IFS=$'\n'; files=$(find experiments -name 'analyse.test.mjs') || { echo "find could not list experiments/ for analyse.test.mjs files" >&2; exit 1; }; nl=$(find experiments -name 'analyse.test.mjs' -path $'*\n*') || { echo "find could not list experiments/ for analyse.test.mjs files" >&2; exit 1; }; [ -z "$nl" ] || { echo "a path has a newline in it" >&2; exit 1; }; case $files in *[^A-Za-z0-9._/\ $'\n'-]*) echo "a path has a character outside A-Za-z0-9 . _ / space -" >&2; exit 1;; esac; if [ -n "$files" ]; then node --test $files; else echo "none yet"; fi)` — keep the parentheses: they run the recipe in a subshell, so the `exit 1` inside it ends only that subshell, not the terminal session a reader pasted it into. Do not drop `set -f; IFS=$'\n'` (without the `IFS=$'\n'`, the unquoted `$files` in the recipe word-splits a slug name containing a space into separate, nonexistent paths). Do not drop the `case` check either: `node --test` treats each of its file arguments as a glob pattern, not a literal path, so a slug name containing a glob character could match a different set of files than the one `find` actually found, or — beside a differently-named, otherwise-matching sibling — resolve to the wrong one of the two, all while still exiting 0. Do not drop the guard (a bare `node --test` with no files falls back to Node's own recursive discovery across the whole checkout, including the unrelated isolated sub-projects under `experiments/temporal-*`), do not drop the `|| { ... exit 1; }` either (without it, a missing or unreadable `experiments/` directory makes `find` fail with nothing on stdout, `$files` ends up empty either way, and the recipe prints "none yet" and exits 0 on a real discovery failure, indistinguishable from a legitimately empty one), and do not write the file-list check as `[ -n "$files" ] && node --test $files || echo "none yet"`: if `$files` is non-empty and the test itself fails, the `&&` chain is false, so the `||` branch still runs, prints "none yet", and the whole line exits 0 on a real test failure.

The site uses static HTML, self-hosted fonts, CSS, native JavaScript and authored SVG. There is no visitor account, third-party tracker, model API or hosted experiment execution. Engine logic comes from the released `bce-engine@0.3.1` package; this repository does not implement its own conformance engine.

The enquiry and activity modules are disabled while `site/data/intake-config.json` has `apiOrigin: null`. Enabling them requires a verified HTTPS intake service: enquiry success follows durable acceptance, retries retain one request key, and activity exports only fixed event/page labels. There are no cookies, visitor identifiers, form values or query strings in activity requests. These counts are interactions rather than unique people. The local brief builder does not submit its contents. Production checks must prove the actual service, private retrieval and reporting path before enabling the endpoint; a mock transport is only a UI test.

## Experiments

The runner executes three packaged BCE recipes: TypeScript module layering, Python module layering and configuration allowlisting. Each compares a clean fixture with a deliberate violation under an unchanged authored rule. A successful discrimination records both GREEN and RED; the demo process exits zero because the experiment succeeded. Its RED outcome represents a gate that would exit one.

Results include the complete transcript, its SHA-256 digest, package/version/integrity, time, execution environment, base checkout revision, hashes of the actual experiment input files, and CI run URL. Local edits are identified by those input hashes; a base revision alone is not proof of an unchanged worktree. Selectors on the site inspect these recordings; the reproduction command runs locally. These are author-controlled mechanism tests, not measurements of agent effectiveness or production reliability.

Every experiment the site lists is on the [experiment ledger](https://odin-labs-ai.github.io/odin-rnd/#all-experiments). Pre-registered experiments are frozen by sha256 before any counted run. EXP 013 and EXP 014 (the two MongoDB studies, `experiments/temporal-document-fit/` and `experiments/temporal-primitive-fit/`) were published with their protocol and raw evidence but **without** a pre-registration; the ledger lists them as "Results published · not pre-registered".

GitHub Actions runs them on main, pull requests, manual dispatch and weekly. Failed discrimination retains its report as a workflow artifact and blocks publication. The previous successful site's timestamp remains unchanged. Artifact retention is 90 days; the site serves its current published record, and the checked-in initial local record is historical evidence, not a claim of continuous liveness.

## Contribute

Start with a question someone else can reproduce. Supply public inputs, a comparison, the expected result, what would refute it, and its limitations. See [the experiment template](.github/ISSUE_TEMPLATE/experiment.yml) and [the publishing guide](docs/PUBLISHING.md).

Code and site content are Apache-2.0. Fonts carry their SIL Open Font License notices. Odin and project names do not grant trademark rights. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Witness projects

- [Test Witness](https://odin-labs-ai.github.io/odin-rnd/projects/test-witness/) · [pilot proposal](site/resources/test-witness-pilot.md)
- [Migration Witness](https://odin-labs-ai.github.io/odin-rnd/projects/migration-witness/) · [pilot proposal](site/resources/migration-witness-pilot.md)
- [CI Witness](https://odin-labs-ai.github.io/odin-rnd/projects/ci-witness/) · [pilot proposal](site/resources/ci-witness-pilot.md)

See [scope and demand rationale](docs/roi-projects.md). These are authored Java fixture demonstrations, not measured customer ROI. The recording identifies its actual local or GitHub Actions environment, workflow run and attempt, source inputs and command receipts. CI re-executes all three projects before building the site; saved local recordings do not establish a public CI result.
