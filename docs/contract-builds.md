# Contract builds

The deployment package provides thin commands around the contract tools. Forge compiles Solidity and writes its artifacts. Noir and Aztec tools compile the refund circuits and L2 contract; Forge cannot compile those sources.

## Setup

Use Node 24 and the Aztec 5.2.0 toolchain (`aztec`, `aztec-nargo`, `aztec-bb`, `aztec-forge`). L1 imports come from the pinned npm package and two pinned Git revisions. Install them once per checkout:

```sh
YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deploy-tools
corepack yarn deploy:build
corepack yarn deploy setup_l1_dependencies
```

`l1-contracts/foundry.toml` sets Solidity 0.8.30, Osaka, optimizer settings, remappings, and the L1 artifact path.

## Build

Run from the repository root:

```sh
corepack yarn deploy build_refund_verifiers
corepack yarn deploy build_l1_contracts
corepack yarn deploy build_l1_stealth_deposit_contracts
corepack yarn deploy build_l2_contracts
corepack yarn deploy build_l1_operation_executor_contract
corepack yarn deploy build_l2_broadcaster
```

| Command | Tool | Output |
| --- | --- | --- |
| Refund verifiers | `aztec-nargo`, `aztec-bb` | `dist/refund_verifiers/{circuits,keys,solidity}` |
| L1 contracts | `aztec-forge build` | `dist/l1_contracts/artifacts` |
| L1 stealth deposit | `aztec-forge build` | `dist/l1_stealth_deposit/artifacts` |
| L2 contract | `aztec compile`, `aztec codegen` | `dist/l2_contracts/{artifacts,bindings}` |
| L1 OperationExecutor | `aztec-forge build` | `dist/l1_operation_executor/artifacts` |
| L2 Broadcaster | `aztec compile`, `aztec codegen` | `dist/l2_broadcaster/{artifacts,bindings}` |

The refund command compares each generated Solidity verifier with the checked-in L1 source. Run it before the core L1 command. The stealth-deposit and L2 commands are independent of the refund build. Each command replaces its own output directory; `dist/` and tool caches are ignored by Git.

The core L1 build includes `ProverSubsidy` and `WithdrawalSubsidy` artifacts.
The core Etherplan spec deploys the prover subsidy and can deploy the withdrawal
subsidy when a verified price feed is supplied. `SIPAFactory` remains in the
stealth-deposit build and release.

These commands build artifacts only. The [deployment pipeline](deployment-pipeline.md) selects artifacts, links the three refund `RelationsLib` libraries, resolves network addresses, and records transactions. The L1 command checks the Solidity mirror constants against Noir and generated TypeScript before compiling.

## Current warning

A clean refund compile with Noir 1.0.0-beta.25 reports an insufficiently constrained Brillig call in the pinned `noir-lang/sha256` v0.2.1 library. The build completes and reproduces the checked-in verifiers, but this warning needs review before mainnet deployment. See [Noir SHA-256 issue #61](https://github.com/noir-lang/sha256/issues/61).
