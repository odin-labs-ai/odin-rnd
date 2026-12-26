# Publishing the workshop

The website source is `site/`. The build emits only `dist/`; development documents, draft release copy, dependencies and local review files are not part of the Pages artifact.

Keep the public project name and Pages prefix `odin-rnd`. The `github-pages` environment receives only the verified artifact from `Public experiments & Pages`. The first deployment uses GitHub's workflow-based Pages setting.

## Branded research domain

The default deployment serves the existing GitHub Pages project URL. For the branded deployment, set the repository variable `RND_PUBLIC_DOMAIN` to `research.odin-labs.ai`. This selects root-based canonical URLs, social previews, sitemap, robots directive and Atom links in the normal build. After editing the publish workflow or build script, rerun the Java 21 fixtures with `node scripts/run-roi-demos.mjs` and the experiments with `pnpm experiment`, as CI does. A local rehearsal uses `RND_PUBLIC_DOMAIN=research.odin-labs.ai pnpm build` followed by `pnpm check`.

Coordinate the Pages custom-domain binding with the DNS operator. Bind the host in Pages settings, then create the DNS-only CNAME `research.odin-labs.ai` pointing to `odin-labs-ai.github.io`. Activate the branded build at cutover and enforce HTTPS once Pages has provisioned its certificate. Before switching social links, verify the homepage, a lab deep link and its old-URL redirect, the work-with-us page, social card, sitemap and robots over HTTPS. The page-view beacon reports from both the research host and the legacy GitHub Pages origin; on the research host it prefixes `/odin-rnd` to the path, so the counted series stays continuous. Its receiver (`api/rnd-hit.js` on odin-labs.ai) must accept both origins. The branded build also rewrites the links in `llms.txt` and `agents.json`. To revert, coordinate removal of the DNS record before releasing the Pages domain binding, clear the repository variable and rebuild for the default address.

## Checking the live site

The `Launch smoke check` workflow is started by hand (Actions, then Run workflow). It reads the live site at `https://research.odin-labs.ai/`: the home, labs, experiments, journal, one-pager, probe, work-with-us and partners pages, every same-site address those pages point to through `a href`, `img src` and `srcset`, `source src` and `srcset`, and `video src` and `poster` (every `srcset` candidate, not only the one a wide screen loads), and each page's social card. It does not read stylesheets, scripts or icons. It only fetches; it needs no secrets and changes nothing. It refuses any other origin, including the old GitHub Pages project URL, which now only redirects to the research host. The same check runs locally with `node scripts/launch-smoke.mjs`. Run it after a deploy that touches navigation, cards or the domain, and before pointing people at the site.

## A new experiment

Add a supported released upstream recipe to `scripts/run-experiments.mjs`, with a human question and a precise method. Update the deliberate three-recipe presence check, add a selector through the generated data and review the outcome. Do not invent a result or turn a failed recipe into a pass to publish a page. A changed upstream output format is a failed experiment until the parser and its meaningful negative cases are reviewed together.

For failure before a report exists, inspect the failed workflow step. A retained report's own revision, time and run URL must be used to identify it. Workflow artifacts expire after 90 days; a durable longitudinal archive is a future extension, not a capability claimed by this edition.

## A new field note

Use a dated article under `site/journal/`, add it to the floor and sitemap, and state:

1. The question or change in ordinary language.
2. What actually happened and in what environment.
3. Why it matters, with measured and expected benefits distinguished.
4. A public source trail, or an explicit internally evidenced boundary.
5. What remains open and what the next experiment could establish.

Every field note also needs its plain opening in `site/data/note-openings.json` (In short, What we found, Why it matters, Limit; `plan: true` for a plan not run yet), and a plan with a published result needs its pair there; the build stops on a note without one (`scripts/note-openings.mjs`).

Link public repositories and source revisions. Check that old availability statements still describe the linked material; the paper archive predates the public BCE engine release. Never promote a dated observation into a current fleet claim.

## The site index and Find

The build writes `dist/data/index.json` (never committed): one item for every experiment, lab, field note, update, tool and guide, from the same sources the pages use (`scripts/site-index.mjs`). The Find page (`site/find/`) searches it and lists it without JavaScript; the related links and breadcrumbs come from it too. A new field note, lab or tool page needs its topics in `site/data/find-topics.json`, a new lab its start day in `site/data/find-lab-dates.json`, and a new published result an outcome or a reason in `site/data/find-outcomes.json`. A new tool needs a `Tool` update in `site/data/updates.json`, which dates it. Each of these stops the build when it is missing, and so does a built field note, lab or tool page that no item lists (a page about the labs that is not a lab is named, with its reason, in `CHROME_WITHOUT_ITEM` in `scripts/site-chrome.mjs`). An experiment listed on the ledger with a raw JSON record and no note gets a record page (`records/<slug>/`, `scripts/site-records.mjs`), and a ledger or update link to a JSON record whose record page was not rendered, or an index item that would still lead to a raw JSON file, stops the build. The build never reads git history to date anything, because the publish workflow's checkout is shallow. The index holds plain text: a title or description with a named character reference the readers do not decode (anything beyond `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`, `&nbsp;` and numeric references) stops the build, so write the character itself (’, —).

A guide needs a publication day in `GUIDE_DATES` in `scripts/site-index.mjs` and topics under `guides` in `site/data/find-topics.json`. Find reads the title and description from the guide page.

## Refreshing progress updates

After changing a result, field note, tool description or other update source, run
`pnpm build --refresh-updates`. This explicit authoring step regenerates
`site/data/updates.json` and the marked update blocks in `site/index.html` and
`site/updates/index.html`, then builds the feeds from the same complete summaries.
Review and commit those source changes. Existing publication dates stay frozen;
new records need a source date or a committed history.

The refresh still runs all publication checks. A normal `pnpm build` refuses stale
updates instead of silently rewriting them. The former
`pnpm build && node scripts/updates.mjs --write` order cannot repair a stale feed,
because the normal build correctly stops before the second command.

## Publication checks

Run the experiments, transcript negative tests, static build and site check. Inspect desktop and mobile in the browser: navigation, station selection, blueprint view, every recipe, transcript, command copy and articles. Verify the deployed `data/site.json` revision and `data/experiments.json` CI URL against the completed Pages workflow. Read the public pages anonymously.

The current claim check rejects known private hosts/customer names, tracking scripts and links outside the approved public repository set. It is a tripwire, not a full semantic privacy or claim audit; review copy and raw experiment output as well.
