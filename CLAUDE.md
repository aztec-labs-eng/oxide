# Oxide

The full system design lives in [DESIGN.md](./DESIGN.md). Read it before making any non-trivial change — it covers the bridge protocol (deposit / withdraw / freeze / forced-exit, where "forced exit" is the umbrella for both the frozen-notes and unclaimed-deposit escape routes), the TEE registration & signing flow, the L1 / L2 / enclave trust model, and the per-component invariants you need to preserve (cross-language constants, storage slots, domain separators, the `FROZEN_NOTES_EXIT_NULLIFIER_COUNT`, etc.).

## Workflow rule: keep DESIGN.md in lockstep with code

Any change to:

- `l1-contracts/src/oxide/**` (TEEPortal, CertManager/NitroValidator forks, escape-door verifier, Caps, TEERegistrationLib)
- `noir-projects/**` (asserted_token_contract, asserted_token_lib, asserted_token_escape_door, unclaimed_deposit_escape_door)
- `yarn-project/tee/**`, `yarn-project/oxide-client/**` (protocol library + client flows)
- `yarn-project/tee-enclave/**`, `yarn-project/tee-local/**`, `yarn-project/tee-attestation/**`, `yarn-project/tee-proxy/**` (enclave runtime, attestation verification, proxy)
- `enclave/**` (Dockerfile, build/deploy scripts, systemd units, CloudFormation)

MUST be reflected in DESIGN.md in the same change. If the code change is genuinely doc-irrelevant (typo fix, comment-only, test-only with no protocol impact), explicitly note that and skip the DESIGN.md update — but make it a deliberate decision, not an omission.

The project-level `Stop` hook (`.claude/settings.json`) checks `git status` and reminds you if any other file changed but DESIGN.md didn't. Treat that reminder as blocking until you've either updated DESIGN.md or recorded why no update is needed.

## Style

Markdown in this repo (notably DESIGN.md) is NOT hard-wrapped at 80 chars — paragraphs are single long lines and the editor handles soft-wrap. Preserve that style on edits.
