# Claim check 001: does jsonrepair fix what its readme says it fixes?

**Status: pre-registered, not yet run.** No counted run happens before this folder is merged to main. The merge is the freeze. This is the first check made with the [claim-check kit](../../docs/claim-checks.md) ("Check your tool's claim").

## The claim

[jsonrepair](https://www.npmjs.com/package/jsonrepair/v/3.15.0) 3.15.0 is an open-source library, ISC licence, that repairs invalid JSON. Its readme starts with a list headed "The following issues can be fixed:". The list has 18 items: missing quotes, commas and brackets; truncated JSON; single and special quotes; Python constants; trailing commas; comments; fenced code blocks; and more. That list is the claim we check, quoted word for word in `proof.json`.

## How

- **Corpus** (`corpus.json`): 54 short inputs, three for each listed issue. Each input is broken in the way its issue names. We wrote them on 2026-12-06 from the readme's list alone, before any run: jsonrepair was not run on them. One case could fairly be repaired two ways (a truncated number), so it accepts both values.
- **Metric:** a case is fixed when the output parses as JSON and equals a value the case accepts, compared as canonical JSON.
- **Verdict, in whole counts:**
  - **held:** at least 49 of the 54 cases are fixed, and at least 2 of 3 in every listed issue;
  - **refuted:** fewer than 41 are fixed, or a listed issue is fixed in none of its three cases;
  - **inconclusive:** anything in between.
- **Tool pin:** version 3.15.0, its registry integrity (sha512), and the sha256 of every file in the package. The pull request's own CI fetches the package and checks both pins, without running the tool on the corpus.
- **Run:** one counted run on a GitHub-hosted `ubuntu-latest` runner, from main. The cases run in the pinned Node 22 image with `docker run --network none`. There are no model calls and no paid services. One repeat run is for reproduction only.

The pre-registration also gives the stop rule, what the check does not establish, and our prediction. That is `proof.json`, pinned by `proof.json.sha256`.

## Why this tool

The candidates were read against the kit's selection rules, in order. The readings are in `site/data/claim-checks/tool-terms.json`. Each was read by an agent from a local copy; there was no web fetch.

| Candidate | Licence read | Outcome |
|---|---|---|
| jsonrepair 3.15.0 | The ISC licence file in the package. It has no clause against benchmarking or naming. | **Chosen.** It is permissive and needs no secret. It runs offline, and its readme lists claims that can be counted and refuted. We expect it to be deterministic, as a pure function of its input, so that the repeat run gives the same recordHash: a prediction, not yet observed, which the pre-registered repeat run tests. People who build agents repair language-model JSON every day. |
| js-tiktoken 1.0.21 | Only the `"license": "MIT"` field; the package ships no licence text. | Not chosen. The full licence was not read. Its one claim ("a port of tiktoken") can only be checked against a reference library that downloads its encodings at run time. |
| Laya (EXP 004) | Second-hand: Apache-2.0, as EXP 004's readme records it. | Not chosen. Each run downloads about 0.8 GB of weights, and floating-point output may differ between machines, so the repeat may not reproduce the hash. |

## Before the page goes live

The receipt page names jsonrepair next to its verdict. The page builder refuses to do that until the licence reading passes the provider-terms rule, and until the licence text the reading hashed is the `LICENSE.md` of the pinned package (the builder fetches the package and compares the sha256). Today the reading is an agent's read, with a founder review still open, so the rule refuses. Two things come first:

1. A human reads the licence.
2. The lab owner decides whether a refuted or inconclusive verdict goes live before the maker has been told. Telling the maker is the lab owner's act.
