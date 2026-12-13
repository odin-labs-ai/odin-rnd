# verify-before-done-search

A Claude Code skill. It teaches a coding agent one loop for an app backed by a vector or full-text search index:
run probes against the running app, read the symptom, fix the cause, re-run every probe, and say done only when
all are green, with the counts. It covers five patterns, each with the evidence and its n.

Pilot material, dated 7 December 2026, revised 9 December 2026. The numbers come from a small pilot study and most n are between 1 and 4.
The evidence it cites is private until a publication decision; the vendor and project pages it cites are public.

## First step

From the root of the project you want the skill in, with this repository cloned next to it as `../odin-rnd`:

```sh
[ ! -h .claude ] && [ ! -h .claude/skills ] && [ ! -h .claude/skills/verify-before-done-search ] && mkdir -p .claude/skills/verify-before-done-search &&
cat ../odin-rnd/tools/skills/verify-before-done-search/SKILL.md > /dev/null && [ ! -e .claude/skills/verify-before-done-search/SKILL.md ] && [ ! -h .claude/skills/verify-before-done-search/SKILL.md ] && (set -C && cat ../odin-rnd/tools/skills/verify-before-done-search/SKILL.md > .claude/skills/verify-before-done-search/SKILL.md)
```

The copy reads the source first, so a missing clone stops it before `SKILL.md` is created (the empty folder from
`mkdir` stays). It refuses (exit 1, no message) if anything is already at that path (a file, a link, a pipe),
so it never overwrites local edits; compare the two files before you replace one by hand. The refusal also
covers a link at any level of `.claude/skills/verify-before-done-search`. An empty `SKILL.md` left there by an older version of this block is not a skill: delete it,
then run the block again.

Claude Code reads project skills from `.claude/skills/<name>/SKILL.md`. To have it in every project, copy the
file to `~/.claude/skills/verify-before-done-search/` instead, after checking that none of `~/.claude`,
`~/.claude/skills` and that folder is a link. Copy `SKILL.md` only: the other files in this folder
are for checking the skill, not for the agent. To read the loop without installing anything, open
[SKILL.md](SKILL.md#the-loop).

The skill has the agent write and run each pattern's probe against its own API, and counts a pattern green only
when that probe is green. Beside the probes it points the agent at the [agent-checks MCP server](../../agent-checks-mcp/)
when it is connected, or else at the [settle meter](../../search-settle-meter/) and the
[pgvector filter probe](../../pgvector-filter-recall/). A pass from those tools never makes a pattern green; each
tool's README says what it checks.

## Check the skill

From the repository root, Node 22, no dependencies (the install-block test also needs a POSIX `sh`):

```sh
node --test tools/skills/verify-before-done-search/*.test.mjs && node tools/skills/verify-before-done-search/lint.mjs
```

The lint checks that the frontmatter has a kebab-case name that matches the folder and a description with a
"Use when" clause, and it flags some values strict YAML would misread (an unquoted value with ": " or " #" or
a leading indicator character, a quote that is not closed); it is not a YAML parser. It checks that every
citation has a row in the Evidence table, no row appears twice, every row's source is marked `repo:` or
`external:` and is cited outside the Evidence section, and every `repo:` path exists. It checks that there are
at least five pattern sections, and that each states an n, cites evidence and has a Probe line with text that
starts "On the scratch store only:" or contains "read-only, from the target". It checks that the loop contains
its scratch-store, embedder, paid-API and stop-and-ask phrases, and that the never-done-on-error and
tools-never-make-a-pattern-green sentences are present. It checks that every `$`-prefixed word in `SKILL.md`,
`HELD.md`, `evals.json` (as parsed) and this README is on an operator allowlist, and that `evals.json` holds
three well-formed evals with integer ids. It checks only that those phrases are present, not that nothing
else in the file contradicts them. The tests include 50 changed copies that must each fail the lint with
their own finding, run the install block above in a temporary folder, and run the lint through a symlink.

## Limits

- CI does not run the skill lint or `skill.test.mjs`; run them by hand with the command above.
- The prompts in `evals.json` have not been run against a model.
- Whether Claude Code picks the skill up from its description was not tested; that needs a model run.
- The agent-checks server only fits apps that implement one of its three task contracts.
- The probes are built to catch the silent failures a good-faith agent build makes. They are not hardened
  against a hostile or malformed server, and the restart steps are the agent's to run (see the skill's Limits
  section).
- The symlink and `--root` tests each start with a clean control run under the same root. The tests that lint
  the shipped folder against this repository need the three tool folders the skill cites to be present.
- One more pattern from the same study is held pending a disclosure decision (`HELD.md`, a placeholder).
