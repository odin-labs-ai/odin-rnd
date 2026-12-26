# EXP 030 results: engine version delta -- SAME

**needsReview: true** until this pull request is reviewed and landed. This note describes an unmerged pull request's own CI run; it is not a published result and is not cited as one anywhere outside this PR.

## Verdict: SAME

The counted run is GitHub Actions run [47597099313](https://github.com/odin-labs-ai/odin-rnd/actions/runs/47597099313) of `.github/workflows/bench-version-delta.yml`, `pull_request` event, head `3dd199b`, started 2026-12-06T02:13:28Z, conclusion `success`. It is the first completed run of this workflow on a head carrying both the frozen preregistration (committed 2026-12-06T02:05:08Z, before this run) and the full harness, per `preregistration.json#/stoppingRule`.

- **Validity control:** the baseline arm (bce-engine 0.3.1) reproduced every field of the published baseline exactly, in all 3 reps, for all 3 recipes. INVALID-HARNESS did not apply.
- **Self-consistency control:** the candidate arm (bce-engine 0.6.4) agreed with itself across all 3 reps, for all 3 recipes. UNSTABLE did not apply.
- **Transcript-integrity control:** for every recipe, `passed`, `cleanScore`, `driftScore` and `violation` were re-derived from its own committed transcript and matched the committed values, and every transcript's own sha256 matched its committed transcriptSha256. `processExitCode` is not re-derived: it is the process exit status the harness recorded, which cannot be read from the transcript text, and the re-derivation of `passed` uses it as recorded. The analysis trusts it as recorded, requires it to be an exit status a process can report (an integer from 0 to 255), and relies on `provenance.json` (below) to bind the records holding it to the counted run (erratum-02.json #7).
- **Comparison:** every primary field (`passed`) and every secondary field (`cleanScore`, `driftScore`, `processExitCode`) matched the published baseline, for all 3 recipes, run on ubuntu-latest / Node v22.23.5.

| recipe | baseline (passed/clean/drift/violation/exit) | candidate (0.6.4) | per-recipe verdict |
|---|---|---|---|
| module-layering | true / 100 / 60 / domain-cannot-import-app / 0 | true / 100 / 60 / domain-cannot-import-app / 0 | SAME |
| python-module-layering | true / 100 / 60 / domain-cannot-import-api / 0 | true / 100 / 60 / domain-cannot-import-api / 0 | SAME |
| configuration-allowlist | true / 100 / 60 / no-feature-beyond-the-day-one-trio / 0 | true / 100 / 60 / no-feature-beyond-the-day-one-trio / 0 | SAME |

`experiments/engine-version-delta/results.json` is the committed record, computed from run 47597099313's six records. `node experiments/engine-version-delta/analyse.mjs --check` recomputes it exactly from the committed `runs/*.json` (the 6 per-job records this run produced, raw transcripts included), after refusing to start unless `runs/` holds exactly the six files `provenance.json` lists, byte for byte.

## Binding the committed records to the counted run

`provenance.json` names the counted run (id 47597099313, attempt 1, head `3dd199ba0f484718ca704089a77c421052f5ff35`) and, for each committed record, the artifact it was uploaded as, the sha256 digest GitHub reports for that artifact, and the sha256 of the `result.json` inside it, which equals the committed file's sha256. On 2026-12-14 all seven artifacts of that run were downloaded and checked: every zip matched its reported digest, every `result.json` was byte-identical to its committed record, and the run's own results artifact was byte-identical to `results.json` as committed before erratum-02. A reader can repeat this while the artifacts are retained (until 2027-03-06):

```
gh api repos/odin-labs-ai/odin-rnd/actions/runs/47597099313 --jq '{run_attempt, head_sha, event, conclusion}'
gh api repos/odin-labs-ai/odin-rnd/actions/runs/47597099313/artifacts --jq '.artifacts[] | {id, name, digest}'
gh api repos/odin-labs-ai/odin-rnd/actions/artifacts/<id>/zip > a.zip   # then: sha256sum a.zip; unzip -p a.zip <member> | sha256sum
```

`<member>` is the artifact's own `member` in `provenance.json`: `result.json` for each of the six `engine-run-*` artifacts, `results.json` for the run's results artifact. The digests and file hashes to compare against are in `provenance.json`. Offline, `--check` compares each of the six committed records with its listed sha256; it does not compare the results artifact's listed sha256 with any bytes (that file is the pre-erratum `results.json`, which differs from the committed one in its `preregistrationSha256` line), so that hash is checked only by the download above. `analyse.mjs` pins `provenance.json`'s own sha256, so editing the manifest (a record hash, the results hash, or the run and artifact metadata) makes `--check` refuse too.

## Corrections after the counted run

`erratum-02.json` (14 Dec 2026) records seven defects an independent review found after the counted run, and their fixes: four in `analyse.mjs` (a symlinked invocation that checked nothing, arm identity taken from a label alone, duplicate recipes resolved by first match, a timed-out recipe readable as a FORMAT verdict), harness fixes in `run.mjs` for any later run (the same symlink check, refusing a timed-out or signalled recipe, and checking the installed tarball's own bytes against the pin), the provenance binding above, and the overstated transcript-integrity wording corrected in this note. No counted field of `results.json` changed; only its `preregistrationSha256` line did, because `analyse.mjs` was re-pinned. For the counted run itself, the harness compared the pin with the registry's reported integrity, not with the installed bytes, so that the executed bytes equal the pinned bytes is not claimed for it.

`erratum-03.json` (17 Dec 2026) records one more `analyse.mjs` defect, found by a later review of erratum-02's own fix: the guard that stops records read without `provenance.json` from overwriting `results.json` checked a lexically normalised spelling of `--out` but wrote the spelling as given, so `<a symlinked directory>/../results.json` reached the committed file (and `--runs-dir` was classified by one resolution and read through a mix of both, without `provenance.json`), and both checks compared path strings, so a hard link, another case on a case-insensitive volume or a firmlinked path passed as another file. `analyse.mjs` now resolves both paths once, as the kernel does, uses only the resolved paths, and decides which file or directory is the committed one by device and inode. Its correction 2 (17 Dec 2026), found by a review of that fix, closes the same guards' failure mode: an identity that could not be read (an I/O error, a permission error, a symlink loop) was taken to be another file or directory, so the committed `runs/` could be read without `provenance.json` and a hard link to the committed `results.json` could be rewritten. `analyse.mjs` now refuses whenever an identity it needs cannot be read, reads whether the committed `results.json` exists from its directory's listing (in any case) rather than from a failed stat, and requires `provenance.json` for the default `runs/` without consulting any stat. Again no counted field of `results.json` changed; only its `preregistrationSha256` line did. The write guard compares the opened file with the identities observed at its checks; it assumes no rename onto the committed path between its last check and the truncation, and `--check` is the backstop for that window.

`erratum-04.json` (19 Dec 2026) corrects how two phrases of the frozen calibration text are to be read: `preregistration.json#/baseline` embeds each recipe's parsed verdict fields and the source file's revision and sha256, not the published file verbatim and no transcript. The published transcripts the calibration compared against are `runs[].transcript` in `site/data/experiments.json` at revision `0621d03e` (sha256 `d64c1aad19bda58b6191630ee57c53a46fbb70bec6b38f0ec218393f330ad214`), each with its own `transcriptSha256`; the counted run's 18 transcripts carry those same hashes. Nothing the analysis reads changed.

## Earlier attempt, not counted

Disclosed 2026-12-13: EXP 030 was first attempted in closed pull request #342 of this repository, under a different, now superseded preregistration (sha256 `d75ecfb05a385f1a5d85ef7766d66dc5f69869ee665e683566e86457898b2f56` at its last head). That attempt ran this same workflow 4 times, all successful (runs 47471987986, 47472295864, 47472494534 and 47590327474), and its own results file also said SAME. This record re-preregistered and restarted its count, so none of those runs is counted here, and the verdict did not change between the two attempts.

## Later CI runs on this pull request

GitHub evaluates this workflow's `pull_request` paths filter against the PR's cumulative base...head diff, not each push's own diff (`.github/workflows/bench-version-delta.yml`'s own header comment and `preregistration.json#/stoppingRule`): once this PR's diff touches a filtered path, every later push re-runs the matrix too, regardless of what that push itself touches. Any such later run is an uncounted replication, never a second counted run. `results.json` stays pinned to run 47597099313 above and is never recomputed from a later run. `gh run list -R odin-labs-ai/odin-rnd -w bench-version-delta.yml` against this PR's branch shows only the chronology: which runs happened, when, and that run 47597099313 came before the later ones. It does not show what any run's artifacts contain or which records produced the committed `results.json`; that is established by the artifact check in "Binding the committed records to the counted run" above (the `gh api` download of run 47597099313's artifacts, compared with the digests and hashes in `provenance.json`), and offline by `analyse.mjs --check`.

## What this does and does not say

Per `preregistration.json#/limits`: this covers only the 3 packaged, author-controlled bench recipes already published as EXP 001-003, only the two pinned engine releases (0.3.1 and 0.6.4), and says nothing about agent effectiveness or production reliability. **A SAME result does not mean the published 0.3.1 card is the version a reader should install** -- card 001 already points readers at the current release; SAME only means the three published verdicts would not have changed had the bench been recorded under 0.6.4.

## Known follow-up, not a blocker here

`/experiments/` listing EXP 030 on the live site needs `site/data/engine-version-delta/{preregistration.json,results.json}` (byte-identical copies) plus a matching home-page field-note row (`scripts/experiment-ledger.mjs` requires one once results exist). House precedent (EXP 017 / review-frontier) adds that copy together with the note at publication time, not at this PR's authoring time -- EXP 023 / record-lander-backlog, pre-registered earlier, also has no `site/data/` copy yet for the same reason.
