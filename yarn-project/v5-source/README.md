# @oxide/v5-source

This package refunds user funds from a frozen v5 source portal. It is the oxide main (Aztec v5) refund path, copied into next for v6 clients that recover v5 funds themselves, such as the wallet. See "The cross-version boundary" in [migration_tests.md](../../engineering-design-docs/migration_tests.md).

## Contents

- `oxide-client/atlatl/process_refund_requests`: the portal calldata for `refundFrozenNotes`, `refundFrozenDeposit` and `refundUnprocessedDeposit`.
- `oxide-client/deposit_refund_eligibility`: the refund path of a swept deposit against the frozen archive.
- `oxide-client/inbox_sibling_path`: the Inbox sibling path of an unprocessed deposit. The v6 fast Inbox has no equivalent.
- The modules that these import, from `oxide-client`, `oxide-lib`, `refund-proof` and `l1-contracts`, and their unit tests from main.
- `src/artifacts/`: the three refund circuits, compiled with Aztec 5.2.0. A v5 portal verifies only proofs of these circuits.
- `src/l1-contracts/abis/OxidePortal.ts`: the v5 portal ABI, without bytecode.

`SOURCE.json` records the main commit, the circuit hashes and the sha256 of each file.

## Rules

- The package depends only on the Aztec 5.2.0 packages (`@aztec/*`). Lint rejects imports of `@aztec-labs/*`, `@aztec-foundation/*` and other `@oxide/*` workspaces, because a v6 module or a next module changes the v5 semantics.
- The files in `src/` are main's files. Only their import paths and formatting change. Do not edit them by hand. Fix a bug on main, then sync.

## Sync from main

1. Check out the oxide main commit in a separate worktree.
2. Compile its circuits with the Aztec 5.2.0 toolchain:
   ```sh
   PATH=$HOME/.aztec/versions/5.2.0/bin:$PATH ./noir-projects/bootstrap.sh build
   ```
3. Generate its L1 ABIs:
   ```sh
   PATH=$HOME/.aztec/versions/5.2.0/bin:$PATH ./l1-contracts/bootstrap.sh build
   (cd yarn-project/l1-contracts && node scripts/gen_abis.mjs)
   ```
4. In this package, copy the files:
   ```sh
   node scripts/sync.mjs <main-worktree>
   ```
5. To check that `src/` matches a main worktree, run `node scripts/sync.mjs <main-worktree> --check`.

## Limits

- The package builds refunds. It does not find the user's notes on the source. A client finds them with a v5 PXE on the source node or its snapshot.
- The v5 SDK and the v6 SDK load in one process for hashing and `bb.js`. A test with v5 and v6 Poseidon2 and two Barretenberg instances in one Node process passed. No test covers a v5 PXE beside a v6 PXE.
