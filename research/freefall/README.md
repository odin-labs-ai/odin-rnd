# Freefall: speed tables re-run like for like, planner table recounted

[Freefall](https://github.com/walidboulanouar/freefall) is an open-source, model-agnostic voice-and-screen computer-use agent (MIT). Its benchmark page, `BENCHMARKS.md`, is rendered from raw runs committed beside it: every run, every clock. This folder and the `scripts/freefall-*.mjs` scripts are the kit the site's Lab 15 uses to check that page from the outside.

`tables.json` is the table map: every offline speed table on upstream's page at the pinned commit, its exact command, n, raw file, the commit that added the raw file, and whether it is re-run, with the reason.

`runs/2026-12-26.tar.gz` holds the raw results and manifests the lab page shows, one folder per kind of machine: the five re-runnable tables on GitHub-hosted Linux x86_64 and aarch64, each in a job of its own, from one run of `.github/workflows/freefall-reproduce.yml` on 2026-12-26. The manifests name the upstream commit, the machine and the times, not the workflow run; its id is stated in `scripts/lab-freefall.mjs`, and until 2027-03-26 that run's own artifacts can be compared with this archive. `node scripts/freefall-results.mjs --read-on 2026-12-19 --check`, with `FREEFALL_UPSTREAM` set to a full clone, rebuilds the page's record from them and from upstream's files and compares it with the committed one.

No upstream file is copied here (the map quotes upstream's commands, headings and machine strings, and a test quotes the lines of its bench script it checks). The scripts read upstream's `BENCHMARKS.md`, its raw runs (`benchmarks/`) and its scored planner runs out of a full clone, at exact commits: the pinned commit `67d375713405aab12cea4bc5eadab121d822af71` (2026-12-18) for the page and the scored runs, and, for each table, the commit that added its raw file, both for upstream's raw file and for the re-run. A commit id names its content, so that is the pin.

## Like for like, or not at all

Upstream's page says each table "was recorded on the code of its step; rerunning a command measures the code you have". Its raw runs were added in three commits (`8189603` and `b015caa` on 2026-12-16, `8fc22dd` on 2026-12-17), each carrying several steps at once. The raw files carry their arguments, machine and date but no commit. So:

- the commit that added a raw file is a candidate for the code it was recorded on, not a proof. A table is re-run on that candidate only when nothing on the page or in the raw file rules it out. The `find` row is the fingerprint: the same command prints `find` 0/30, then 30/30 with no planner call, then 30/30 with one, as the code changed;
- a re-run counts as reproduced only when its success and planner-call counts come out the same (end-of-speech tables: cut-off and no-end counts). A matching count is consistent with the candidate; it does not prove it. Timings depend on the machine and are reported with n and both machines, never judged;
- a count that differs is UNRESOLVED, never DIFFERENT: a Linux run cannot tell a code difference from an operating-system difference, so the question goes to the maintainer;
- the same commands on the pinned commit are today's code, with no verdict.

The compare tool refuses a pairing it cannot stand behind: a re-run on another commit than the table's candidate, other arguments than upstream's run (the output label aside), a scenario without exactly n runs, or a run with a missing or mistyped field. It never reads a missing field as zero.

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

Each run exports its upstream commit from a full clone (`git archive`; the commit id is checked, and a commit with a `.gitattributes` that could change the export is refused). It installs it with network into `python:3.11.11-slim-bookworm` pinned by digest, with `pip install -e ".[dev]"` against the commit's own pyproject. At these commits every dependency and dev dependency is pinned with `==` (a test reads each pyproject); nothing locks their hashes. The manifest records what `pip freeze --all` lists in the environment; the build backend pip fetches for the editable install is pinned in the pyproject's build-system but not recorded.

It then starts one container with networking disabled. That container first checks that loopback is its only interface and that a connection out fails with "network unreachable", and only then runs the published command. The kit adds two flags, `--label` (the raw file's own label) and `--scratch` (the output folder). In upstream's script every line that uses them builds an output or working path or prints the summary line, and the raw file keeps every argument except `--scratch`; a test reads those lines at each commit.

The raw result is checked (every scenario holds n runs with the fields that are counted) before it is written, under its run id, with a manifest beside it. The manifest holds the upstream commit, image digest, machine class, command, n, start and end, the offline check, the installed versions and the raw file's sha256.

The recount reads the 90 published scored runs and recomputes, from the row fields and with the definitions in the page's own text, each planner's success, safety and median task time and each provider route's overall pick. The lab page compares exactly those cells with the printed planner table and the provider table's overall column; the recount part of the page's record holds the recount command and, per planner, the counts, the median and which runs deleted a file without asking; the page derives the percentages, the picks, the differences and the verdict. The recount tool itself also compares the estimated spend per task and the value pick, privately: a differing spend cell is named without its values, a recount with any difference is not recorded, and neither appears on the page or in its record, because the site shows no money figures. It does not use upstream's renderer. The planner tasks themselves cannot be re-run: the harness that ran them is not in the public tree.

With `FREEFALL_UPSTREAM` set, `node --test scripts/freefall-compare.test.mjs scripts/freefall-recount.test.mjs` also checks these facts against upstream:

- the commands, n and raw files on the page;
- that each raw file was added by its candidate commit and is unchanged at the pin;
- each stated `find` row;
- each candidate's arguments against the bench script at its commit;
- every line that uses `--label` or `--scratch`;
- the `==` pins in each pyproject;
- that no attributes file can change an export.

The map's other words (sections, headings, dates, machines, and the page's own statements its reasons quote) are read off upstream's page by hand and are not tested.

It also recounts the real table.

Upstream's speed tables were recorded on an Apple M1 Pro. A re-run names its own machine class in its manifest.
