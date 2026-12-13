# EXP 030 results: engine version delta -- SAME

**needsReview: true** until this pull request is reviewed and landed. This note describes an unmerged pull request's own CI run; it is not a published result and is not cited as one anywhere outside this PR.

## Verdict: SAME

The counted run is GitHub Actions run [47597099313](https://github.com/odin-labs-ai/odin-rnd/actions/runs/47597099313) of `.github/workflows/bench-version-delta.yml`, `pull_request` event, head `3dd199b`, started 2026-12-06T02:13:28Z, conclusion `success`. It is the first completed run of this workflow on a head carrying both the frozen preregistration (committed 2026-12-06T02:05:08Z, before this run) and the full harness, per `preregistration.json#/stoppingRule`.

- **Validity control:** the baseline arm (bce-engine 0.3.1) reproduced every field of the published baseline exactly, in all 3 reps, for all 3 recipes. INVALID-HARNESS did not apply.
- **Self-consistency control:** the candidate arm (bce-engine 0.6.4) agreed with itself across all 3 reps, for all 3 recipes. UNSTABLE did not apply.
- **Transcript-integrity control:** every recipe's committed fields were re-derived from its own committed transcript and matched; every transcript's own sha256 matched its committed transcriptSha256.
- **Comparison:** every primary field (`passed`) and every secondary field (`cleanScore`, `driftScore`, `processExitCode`) matched the published baseline, for all 3 recipes, run on ubuntu-latest / Node v22.23.5.

| recipe | baseline (passed/clean/drift/violation/exit) | candidate (0.6.4) | per-recipe verdict |
|---|---|---|---|
| module-layering | true / 100 / 60 / domain-cannot-import-app / 0 | true / 100 / 60 / domain-cannot-import-app / 0 | SAME |
| python-module-layering | true / 100 / 60 / domain-cannot-import-api / 0 | true / 100 / 60 / domain-cannot-import-api / 0 | SAME |
| configuration-allowlist | true / 100 / 60 / no-feature-beyond-the-day-one-trio / 0 | true / 100 / 60 / no-feature-beyond-the-day-one-trio / 0 | SAME |

`experiments/engine-version-delta/results.json` is the committed record, pinned to run 47597099313. `node experiments/engine-version-delta/analyse.mjs --check` recomputes it exactly from the committed `runs/*.json` (the 6 per-job records this run produced, raw transcripts included). Run it exactly as written, with that relative path from the repository root: `analyse.mjs` (like `run.mjs`) only starts when the path it is given is its own real path, so invoking it through a symlinked absolute path, such as a symlinked temporary directory, exits 0 without checking anything.

## Earlier attempt, not counted

Disclosed 2026-12-13: EXP 030 was first attempted in closed pull request #342 of this repository, under a different, now superseded preregistration (sha256 `d75ecfb05a385f1a5d85ef7766d66dc5f69869ee665e683566e86457898b2f56` at its last head). That attempt ran this same workflow 4 times, all successful (runs 47471987986, 47472295864, 47472494534 and 47590327474), and its own results file also said SAME. This record re-preregistered and restarted its count, so none of those runs is counted here, and the verdict did not change between the two attempts.

## Later CI runs on this pull request

GitHub evaluates this workflow's `pull_request` paths filter against the PR's cumulative base...head diff, not each push's own diff (`.github/workflows/bench-version-delta.yml`'s own header comment and `preregistration.json#/stoppingRule`): once this PR's diff touches a filtered path, every later push re-runs the matrix too, regardless of what that push itself touches. Any such later run is an uncounted replication, never a second counted run. `results.json` stays pinned to run 47597099313 above and is never recomputed from a later run; a reader can confirm this directly with `gh run list -R odin-labs-ai/odin-rnd -w bench-version-delta.yml` against this PR's branch.

## What this does and does not say

Per `preregistration.json#/limits`: this covers only the 3 packaged, author-controlled bench recipes already published as EXP 001-003, only the two pinned engine releases (0.3.1 and 0.6.4), and says nothing about agent effectiveness or production reliability. **A SAME result does not mean the published 0.3.1 card is the version a reader should install** -- card 001 already points readers at the current release; SAME only means the three published verdicts would not have changed had the bench been recorded under 0.6.4.

## Known follow-up, not a blocker here

`/experiments/` listing EXP 030 on the live site needs `site/data/engine-version-delta/{preregistration.json,results.json}` (byte-identical copies) plus a matching home-page field-note row (`scripts/experiment-ledger.mjs` requires one once results exist). House precedent (EXP 017 / review-frontier) adds that copy together with the note at publication time, not at this PR's authoring time -- EXP 023 / record-lander-backlog, pre-registered earlier, also has no `site/data/` copy yet for the same reason.
