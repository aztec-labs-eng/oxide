# Oxide Implementation Plan

![[Oxide Contract Design.canvas|Oxide Contract Design]]

## Goal

Build the Oxide prototype in five stages:

1. [Phase 1 - L1 portal](docs/phase-1-l1-portal.md) - L1 deposit live, full surface visible
2. [Phase 2 - L2 deposit claim](docs/phase-2-l2-claim.md)
3. [Phase 3 - L2 withdrawal](docs/phase-3-l2-withdrawal.md)
4. [Phase 4 - L1 withdrawal claim](docs/phase-4-l1-withdrawal.md)
5. [Phase 5 - `TEE` class](docs/phase-5-tee.md) - off-chain, with the final API shape but fake verification to start
6. [Phase 6 - Real enforcement](docs/phase-6-enforcement.md) - flip on the on-chain signature checks and registries

For steps 1 - 4, treat the system as if everything is sound. The point is to get the bridge path working before introducing the real trust model. Phases 5 and 6 are taken in vertical slices (deposit first, withdrawal next) so the off-chain shape and on-chain enforcement land together and actually constrain each other.

## Core decisions

- This note is a plan, not an implementation document
- The canvas component notes under `Canvas/Obsidion/` are the reusable source of truth for snippets and interface sketches
- The per-phase docs under `docs/` summarize order, scope, and decisions; they do not replace the canvas
- Use the official Aztec local network when implementing, not the historical sandbox

## Repo layout

- `packages/l1-contracts` - Foundry project (Phase 1, Phase 4)
- `packages/l2-contracts` - Aztec.nr project (Phase 2, Phase 3, added when we get there)
- `packages/tee` - TypeScript off-chain class (Phase 5, added when we get there)

## What this means in practice

The first four phases are about proving that the portal and bridge flow works end to end.

Only after that works do we start layering in:

- TEE-produced digests and signatures
- registry checks
- finalized-root checks
- the full trust model from the design

## Environment notes

- Foundry for L1 tests (pinned to `v4.2.0-aztecnr-rc.2` of `aztec-packages` for `IInbox` / `IOutbox` / `DataStructures`)
- Official Aztec local network for cross-chain smoke tests
- Avoid the old sandbox
- Pin one Aztec version across CLI, Aztec.js, and Aztec.nr
- Keep the first e2e loop as light as possible

## Open follow-up

Once the basic bridge path works, decide whether the TEE-enabled flow should:

- extend the existing live methods, or
- be added as parallel TEE-enabled methods

Default preference: keep the first working bridge path simple, then add the TEE-enabled layer on top.
