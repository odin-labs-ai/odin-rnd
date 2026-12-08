# verify-before-done-search

A Claude Code skill. It teaches a coding agent one loop for an app backed by a vector or full-text search index:
run probes against the running app, read the symptom, fix the cause, re-run every probe, and say done only when
all are green, with the counts. It covers five patterns, each with the evidence and its n.

Pilot material, dated 7 December 2026. The numbers come from a small pilot study and most n are between 1 and 6.
The evidence it cites is private until a publication decision; the vendor and project pages it cites are public.

## First step

From the root of the project you want the skill in, with this repository cloned next to it as `../odin-rnd`:

```sh
mkdir -p .claude/skills/verify-before-done-search
cp ../odin-rnd/tools/skills/verify-before-done-search/SKILL.md .claude/skills/verify-before-done-search/
```

Claude Code reads project skills from `.claude/skills/<name>/SKILL.md`. To have it in every project, copy the
file to `~/.claude/skills/verify-before-done-search/` instead. Copy `SKILL.md` only: the other files in this folder
are for checking the skill, not for the agent. To read the loop without installing anything, open
[SKILL.md](SKILL.md#the-loop).

The skill works best with the [agent-checks MCP server](../../agent-checks-mcp/) connected. Without it, it points
the agent at the [settle meter](../../search-settle-meter/) and the [pgvector filter probe](../../pgvector-filter-recall/),
or at probes the agent writes against its own API.

## Check the skill

From the repository root, Node 22, no dependencies:

```sh
node --test tools/skills/verify-before-done-search/*.test.mjs
node tools/skills/verify-before-done-search/lint.mjs
```

The lint checks the frontmatter, that every citation has an Evidence row and every `repo:` path exists, that each pattern states its n, and that every
database operator the skill names is on an allowlist. The tests include 18 changed copies that must each fail
the lint with their own finding.

## Limits

- The prompts in `evals.json` have not been run against a model.
- Whether Claude Code picks the skill up from its description was not tested; that needs a model run.
- The agent-checks server only fits apps that implement one of its three task contracts.
- One more pattern from the same study is held pending a disclosure decision (`HELD.md`, a placeholder).
