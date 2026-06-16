#!/usr/bin/env bash
# Stop hook: if code under tracked source dirs changed but no engineering-design-docs/
# file did, remind Claude to update the design docs (or explicitly state why no
# update is needed). The core protocol spec lives at engineering-design-docs/oxide.md.
#
# Loop guard: respects `stop_hook_active` in the JSON input — if Claude is
# already responding to a Stop-hook prompt, this hook stays silent to avoid
# infinite re-prompts.
set -u

INPUT="$(cat)"
STOP_ACTIVE="$(printf '%s' "$INPUT" | jq -r '.stop_hook_active // false' 2>/dev/null || echo false)"
if [ "$STOP_ACTIVE" = "true" ]; then
  exit 0
fi

REPO="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null)}"
if [ -z "$REPO" ] || [ ! -d "$REPO/.git" ]; then
  exit 0
fi

cd "$REPO" || exit 0

# Files the workflow rule considers "design-relevant".
RELEVANT_REGEX='^(l1-contracts/src/|noir-projects/|yarn-project/(tee|oxide-client|tee-enclave|tee-local|tee-attestation|tee-proxy)/|enclave/)'

CHANGED="$(git status --porcelain | awk '{print $2}' | grep -E "$RELEVANT_REGEX" || true)"
if [ -z "$CHANGED" ]; then
  exit 0
fi

DESIGN_CHANGED="$(git status --porcelain engineering-design-docs/ 2>/dev/null)"
if [ -n "$DESIGN_CHANGED" ]; then
  exit 0
fi

cat >&2 <<EOF
[design-check] Design-relevant files changed but no engineering-design-docs/ file was updated:

$CHANGED

Per CLAUDE.md, update engineering-design-docs/oxide.md (or the relevant engineering-design-docs/ doc) to reflect the change, OR explicitly state why no doc update is needed (e.g. comment-only, test-only with no protocol impact) before stopping.
EOF
exit 2
