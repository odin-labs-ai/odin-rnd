# Freefall: speed tables re-run like for like, planner table recounted

[Freefall](https://github.com/walidboulanouar/freefall) is an open-source, model-agnostic voice-and-screen computer-use agent (MIT). Its benchmark page, `BENCHMARKS.md`, is rendered from raw runs committed beside it: every run, every clock. This folder holds what the site's Lab 15 uses to check that page from the outside.

## What is here

| Path | What |
|---|---|
| `tables.json` | The table map: every offline speed table on upstream's page at the pinned commit, its exact command, n, raw file, the commit that published the raw file, and whether it can be re-run on a public commit, with the reason. |

Nothing from upstream is copied here. The scripts read upstream's `BENCHMARKS.md`, its raw runs (`benchmarks/`) and its scored planner runs out of a full clone, at exact commits: the pinned commit `67d375713405aab12cea4bc5eadab121d822af71` (2026-12-18) for the page and the scored runs, and each table's publishing commit for its re-run. A commit id names its content, so that is the pin. Each raw run file is byte-identical at its publishing commit and at the pin (a test checks this when a clone is at hand).

Every re-run writes the raw result exactly as upstream's script wrote it and a manifest beside it: upstream commit, image digest, machine class, command, n, start and end, and the offline check. The site's record keeps the sha256 of each of those files.

## Like for like, or not at all

Upstream's page says each table "was recorded on the code of its step; rerunning a command measures the code you have". Its raw runs were published in three commits (`8189603` and `b015caa` on 2026-12-16, `8fc22dd` on 2026-12-17), each carrying several steps at once. The raw files carry their arguments, machine and date but no commit. So:

- a table is re-run only on the commit that published its raw file, and only when nothing on the page or in the raw file rules that commit out. The `find` row is the fingerprint: the same command prints `find` 0/30, then 30/30 with no planner call, then 30/30 with one, as the code changed;
- it counts as reproduced only when its success and planner-call counts come out the same (end-of-speech tables: cut-off and no-end counts). Timings depend on the machine and are reported with n and both machines, never judged;
- a count that differs is UNRESOLVED, never DIFFERENT: our Linux run cannot tell a code difference from an operating-system difference, so the question goes to the maintainer;
- the same commands on the pinned commit are reported as today's code, with no verdict.

## Reproduce

Needs git, docker and Node 22. From the repository root:

```sh
git clone https://github.com/walidboulanouar/freefall.git ../freefall   # a full clone; or let the kit clone it
export FREEFALL_UPSTREAM=../freefall
node scripts/freefall-rerun.mjs --list
node scripts/freefall-rerun.mjs --candidates --machine-class "your machine class"
node scripts/freefall-rerun.mjs --today --machine-class "your machine class"
node scripts/freefall-compare.mjs --runs research/freefall/runs/local
node scripts/freefall-recount.mjs
```

Each run exports its upstream commit from a full clone (`git archive`, the commit id checked), installs it with network into `python:3.11.11-slim-bookworm` pinned by digest, then runs the published command in a second container with networking disabled. Before the bench starts it checks that an outside connection is refused. It adds only `--label` (the raw file's own label) and `--scratch` (the output folder) to the published command; neither changes what is measured.

The recount reads the 90 published scored runs and recomputes success, safety, the median task time and the per-route picks from the row fields, with the definitions in the page's own text, then compares every cell with the printed table. It does not use upstream's renderer. The planner tasks themselves cannot be re-run: the harness that ran them is not in the public tree.

With `FREEFALL_UPSTREAM` set, `node --test scripts/freefall-compare.test.mjs scripts/freefall-recount.test.mjs` also checks the map against upstream's page and recounts the real table.

Upstream's speed tables were recorded on an Apple M1 Pro; our runs are on GitHub-hosted Linux runners (`ubuntu-latest`, x86_64, and `ubuntu-24.04-arm`, aarch64).
