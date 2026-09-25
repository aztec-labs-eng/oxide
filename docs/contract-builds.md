# Contract builds

These scripts are thin wrappers around the contract tools. Forge compiles Solidity and writes its artifacts. Noir and Aztec tools compile the refund circuits and L2 contract; Forge cannot compile those sources.

## Setup

Use Node 24 and the Aztec 5.2.0 toolchain (`aztec`, `aztec-nargo`, `aztec-bb`, `aztec-forge`). L1 imports come from the pinned npm package and two pinned Git revisions. Install them once per checkout:

```sh
node scripts/setup_l1_dependencies.mjs
```

`l1-contracts/foundry.toml` sets Solidity 0.8.30, Osaka, optimizer settings, remappings, and the L1 artifact path.

## Build

Run from the repository root:

```sh
node scripts/build_refund_verifiers.mjs
node scripts/build_l1_contracts.mjs
node scripts/build_l2_contracts.mjs
```

| Command | Tool | Output |
| --- | --- | --- |
| Refund verifiers | `aztec-nargo`, `aztec-bb` | `dist/refund_verifiers/{circuits,keys,solidity}` |
| L1 contracts | `aztec-forge build` | `dist/l1_contracts/artifacts` |
| L2 contract | `aztec compile`, `aztec codegen` | `dist/l2_contracts/{artifacts,bindings}` |

The refund command compares each generated Solidity verifier with the checked-in L1 source. Run it before the L1 command. The L2 command is independent. Each command replaces its own `dist/` directory; `dist/` and tool caches are ignored by Git.

These scripts build artifacts only. The deployment pipeline will hash and select artifacts, link the three refund `RelationsLib` libraries, resolve network addresses, and record transactions. A release check should also verify that the checked-in Solidity constants still match the Noir source.

## Current warning

A clean refund compile with Noir 1.0.0-beta.25 reports an insufficiently constrained Brillig call in the pinned `noir-lang/sha256` v0.2.1 library. The build completes and reproduces the checked-in verifiers, but this warning needs review before mainnet deployment. See [Noir SHA-256 issue #61](https://github.com/noir-lang/sha256/issues/61).
