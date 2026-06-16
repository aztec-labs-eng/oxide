# yarn-project

TypeScript workspaces for oxide-infra.

This is a **separate yarn workspace root** from the repo-root `yarn-project/` (its own
`yarn install`, `.yarn/`, and lockfile) — the shared-infra subsystem's resolver/gateway stack,
kept isolated from the per-version deploy workspace. Hoisting both under one top-level workspace
was considered and deferred: the main motivation was single-sourcing the toolchain version pins
(foundry / aztec), and the shared CI composite action (`.github/actions/setup-aztec-toolchain`)
already does that, so a hoist would add cross-tree coupling for little remaining benefit.

Workspaces (`@oxide/*`):

- `resolver-lib/` — shared TypeScript resolution helpers for the off-chain resolver/gateway path.
- `l1-contracts/` — typed ABI and bytecode wrappers generated from `shared-l1/out`.
- `resolver-proof/` — in-process proof generation wrapper for `noir-projects/resolver_circuit`.
- `end-to-end/` — Jest integration tests that exercise the registry, wrappers, and real resolver circuit.

```
./bootstrap.sh                # yarn install + build every @oxide workspace
./bootstrap.sh format [--check] [<pkg>...]
./bootstrap.sh lint           # / lint:fix
./bootstrap.sh test
yarn workspace @oxide/end-to-end run test:e2e
./bootstrap.sh clean-lite     # remove dest/
./bootstrap.sh clean          # git clean -ffdx . (scoped to yarn-project/)
```
