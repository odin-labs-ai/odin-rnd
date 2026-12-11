# Binds a PR text screen run (pr-text.yml, on workflow_run) to one open pull request at the requested head, and writes
# what scripts/pr-text-screen.mjs lays out: <out>/event.json (the pull request) and <out>/commits.json (its commits).
#
#   bash scripts/pr-text-bind.sh <workflow_run event.json> <owner/repo> <out dir>
#
# Two API reads: the pull request by number, then the compare of its base sha and the run's head sha (both immutable,
# one response, never paginated). scripts/pr-text-bind.mjs checks both before anything is written. Fail closed: any
# failed call or refused check stops here with a nonzero exit, and neither output file exists, so the screen never runs.
set -euo pipefail
[ "$#" -eq 3 ] || { echo 'pr-text bind: usage: bash scripts/pr-text-bind.sh <event.json> <owner/repo> <out dir>' >&2; exit 1; }
event="$1"; repo="$2"; out="$3"
bind="$(dirname "$0")/pr-text-bind.mjs"
rm -f "${out}/event.json" "${out}/commits.json"
pr="$(node "${bind}" number "${event}")"
gh api "repos/${repo}/pulls/${pr}" > "${out}/pull.json"
range="$(node "${bind}" range "${event}" "${out}/pull.json" "${repo}")"
gh api "repos/${repo}/compare/${range}" > "${out}/compare.json"
node "${bind}" event "${event}" "${out}/pull.json" "${out}/compare.json" "${repo}" > "${out}/event.json.part"
node "${bind}" commits "${event}" "${out}/pull.json" "${out}/compare.json" "${repo}" > "${out}/commits.json.part"
mv "${out}/event.json.part" "${out}/event.json"
mv "${out}/commits.json.part" "${out}/commits.json"
