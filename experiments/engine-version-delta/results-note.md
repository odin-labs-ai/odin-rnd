# EXP 030 results: engine version delta -- SAME

**needsReview: true** until mitchells-mbp lands this PR. This note describes an unmerged pull request's own CI run; it is not a published result and is not cited as one anywhere outside this PR.

## Verdict: SAME

The counted run is GitHub Actions run [47471987986](https://github.com/odin-labs-ai/odin-rnd/actions/runs/47471987986) of `.github/workflows/bench-version-delta.yml`, `pull_request` event, head `9112508` on `herd/bigleap-win-bench-delta`, started 2026-12-05T03:13:04Z, conclusion `success`. It is the first completed run of this workflow on a head carrying both the frozen preregistration (committed 2026-12-05T02:49:38Z, before this run) and the full harness, per `preregistration.json#/stoppingRule`.

- **Validity control:** the baseline arm (bce-engine 0.3.1) reproduced every field of the published baseline exactly, in all 3 reps, for all 3 recipes. INVALID-HARNESS did not apply.
- **Self-consistency control:** the candidate arm (bce-engine 0.6.4) agreed with itself across all 3 reps, for all 3 recipes. UNSTABLE did not apply.
- **Comparison:** every primary field (`passed`) and every secondary field (`cleanScore`, `driftScore`, `processExitCode`) matched the published baseline, for all 3 recipes, run on ubuntu-latest / Node v22.23.5.

| recipe | baseline (passed/clean/drift/violation/exit) | candidate (0.6.4) | per-recipe verdict |
|---|---|---|---|
| module-layering | true / 100 / 60 / domain-cannot-import-app / 0 | true / 100 / 60 / domain-cannot-import-app / 0 | SAME |
| python-module-layering | true / 100 / 60 / domain-cannot-import-api / 0 | true / 100 / 60 / domain-cannot-import-api / 0 | SAME |
| configuration-allowlist | true / 100 / 60 / no-feature-beyond-the-day-one-trio / 0 | true / 100 / 60 / no-feature-beyond-the-day-one-trio / 0 | SAME |

`experiments/engine-version-delta/results.json` is the committed record; `node experiments/engine-version-delta/analyse.mjs --check` recomputes it exactly from the committed `runs/*.json` (the 6 per-job records this run produced, raw transcripts included).

## What this does and does not say

Per `preregistration.json#/limits`: this covers only the 3 packaged, author-controlled bench recipes already published as EXP 001-003, only the two pinned engine releases (0.3.1 and 0.6.4), and says nothing about agent effectiveness or production reliability. **A SAME result does not mean the published 0.3.1 card is the version a reader should install** -- card 001 already points readers at the current release; SAME only means the three published verdicts would not have changed had the bench been recorded under 0.6.4.

## Known follow-up, not a blocker here

`/experiments/` listing EXP 030 on the live site needs `site/data/engine-version-delta/{preregistration.json,results.json}` (byte-identical copies) plus a matching home-page field-note row (`scripts/experiment-ledger.mjs` requires one once results exist). The house precedent for this (EXP 017 / review-frontier) adds that copy together with the note at publication time, not at this PR's authoring time -- EXP 023 / record-lander-backlog, pre-registered earlier, also has no `site/data/` copy yet for the same reason. This is the OUTCOME the mission ledger tracks, not a LANE-DONE item for this PR.
