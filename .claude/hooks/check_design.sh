#!/usr/bin/env bash
# Stop hook: if code under tracked source dirs changed but DESIGN.md did not,
# remind Claude to update DESIGN.md (or explicitly state why no update is needed).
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

DESIGN_CHANGED="$(git status --porcelain DESIGN.md 2>/dev/null)"
if [ -n "$DESIGN_CHANGED" ]; then
  exit 0
fi

cat >&2 <<EOF
[design-check] Design-relevant files changed but DESIGN.md was not updated:

$CHANGED

Per CLAUDE.md, update DESIGN.md to reflect the change, OR explicitly state why no doc update is needed (e.g. comment-only, test-only with no protocol impact) before stopping.
EOF
exit 2
