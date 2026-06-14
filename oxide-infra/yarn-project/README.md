# yarn-project

TypeScript workspaces for oxide-infra.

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
