# Contract build design

Status: implemented for the core bridge. The build commands are Node programs invoked explicitly with `node`. They invoke Nargo, Barretenberg, Aztec codegen, and Foundry; Node handles orchestration, file hashes, and JSON manifests.

This workspace started as a source-only slice. The build definitions and package manifests now live here. L1 npm dependencies use a committed `package-lock.json`; the Nitro and Solarity source revisions are checked out at fixed commits. Noir dependencies use version tags in `Nargo.toml` because this Nargo release resolves Git dependencies by tag.

## Goal

Produce reproducible, content-addressed artifacts for the Oxide contracts. A later deployment pipeline will consume these artifacts and supply network addresses, constructor arguments, signers, and transaction policy. The build output is tied to exact source and toolchain inputs.

The first target is the core bridge: the L1 trust contracts, three refund verifiers, `OxidePortal`, `PlainWithdrawalExecutor`, and the L2 `OxideToken`. Optional feature contracts can be added as explicit build targets.

## Commands and ownership

| Command | Reads | Writes |
| --- | --- | --- |
| `node scripts/build_refund_verifiers.mjs` | The three refund Noir circuits, their libraries, and pinned Noir/Barretenberg tools | `dist/refund_verifiers/` |
| `node scripts/build_l1_contracts.mjs` | L1 Solidity, pinned Solidity dependencies, shared Noir constants, and the refund verifier output | `dist/l1_contracts/` |
| `node scripts/build_l2_contracts.mjs` | Aztec contract Noir source, its libraries, and the pinned Aztec toolchain | `dist/l2_contracts/` |

Each command owns one `dist/` output tree and may replace only that tree. Nargo also writes ignored `target/` caches in its package directories; Foundry uses ignored `l1-contracts/node_modules` and `l1-contracts/.deps` for pinned dependencies. `build_l1_contracts` requires a valid refund verifier manifest and checks its generated Solidity against the corresponding committed files. It does not run the refund command implicitly. `build_l2_contracts` is independent of both commands. Run the commands in this order:

```text
build_refund_verifiers ──→ build_l1_contracts
build_l2_contracts       (independent)
```

The L1 command also regenerates the Solidity mirror of `noir-projects/oxide_lib/src/constants.nr` into its own output tree and checks it against `l1-contracts/src/generated/OxideConstants.gen.sol` before compiling. This keeps a shared source constant from silently drifting between languages. The generator currently supports the expressions used by this snapshot and deliberately stops if the Poseidon secret input changes.

Run from the repository root:

```sh
node scripts/build_refund_verifiers.mjs
node scripts/build_l1_contracts.mjs
node scripts/build_l2_contracts.mjs
```

Required local tools: Node 24, Aztec 5.2.0 (`aztec`, `aztec-nargo`, `aztec-bb`, `aztec-forge`), npm, and Git. The L1 command downloads its pinned npm and Git dependencies on first use. A changed refund verifier can be refreshed in the committed Solidity source with `node scripts/build_refund_verifiers.mjs --update-checked-in`; review that generated change before using the new artifact bundle.

## Output layout

```text
dist/
  refund_verifiers/
    circuits/                 # compiled Noir circuit JSON
    keys/                     # verification keys
    solidity/                 # generated Solidity verifiers
    manifest.json
  l1_contracts/
    generated/                # regenerated shared Solidity constants
    artifacts/                # Foundry artifacts, preserving source paths
    manifest.json
  l2_contracts/
    artifacts/                # Aztec contract JSON
    bindings/                 # generated TypeScript contract interfaces
    manifest.json
```

The implementation will gitignore `dist/`. The artifact store for a release can archive the three directories by their manifest hashes. L1 artifact paths retain their source-file component: all three generated refund verifier files define a contract named `HonkVerifier`, so flattening by contract name would collide. Each manifest maps a stable logical name, such as `FrozenNotesRefundVerifier`, to its path-qualified artifact.

## Build steps

### Refund verifiers

1. Compile each refund circuit with the pinned `aztec-nargo` compiler.
2. Derive its verification key with `aztec-bb write_vk --scheme ultra_honk --oracle_hash keccak`.
3. Generate its Solidity verifier with `bb write_solidity_verifier --scheme ultra_honk --disable_zk`.
4. Record hashes of the circuit JSON, verification key, and Solidity file. Check that each generated verifier matches its committed `l1-contracts/src/generated/*RefundVerifier.sol` counterpart.

The proof generator in `yarn-project/refund-proof/src/index.ts` uses the EVM no-ZK verifier target, so the verifier mode is a compatibility input, not an interchangeable formatting choice. The current Noir compiler emits a warning about an insufficiently constrained Brillig call in the source snapshot's pinned `noir-lang/sha256` v0.2.1 on a clean refund build. The refund and derived L1 manifests set `productionReady: false` until that warning is resolved and reviewed. A successful build is suitable for local integration work, not mainnet deployment approval.

### L1 contracts

1. Check the refund manifest and generated-file comparisons.
2. Regenerate and compare the Solidity mirror of the Noir constants.
3. Compile the selected L1 sources with `aztec-forge`, retaining ABI, creation bytecode, deployed bytecode, metadata, and library link references.
4. Check runtime code sizes and emit a manifest of tool versions, input hashes, output hashes, and path-qualified contract artifacts.

The initial compiler baseline for this source snapshot is Solidity 0.8.30, Osaka EVM target, optimizer enabled, one optimizer run. Solidity imports require pinned Aztec L1 artifacts, OpenZeppelin variants, and Nitro validation primitives; their exact revisions and remappings are build inputs. The three refund verifiers each link a path-qualified `RelationsLib`; the L1 manifest lists these libraries and each contract's link references. Deployment must supply the linked addresses.

### L2 contracts

1. Compile Aztec contract packages with `aztec compile --inliner-aggressiveness 0` using the pinned Aztec toolchain.
2. Generate typed interfaces with `aztec codegen` from the compiled JSON artifacts.
3. Record the artifact and binding hashes, source inputs, dependencies, and tool versions in the L2 manifest.

The source snapshot's build toolchain baseline is Aztec 5.2.0 and Node 24. Yarn is not used by these three commands. The L2 compiler, Aztec libraries, and deployment client must be upgraded together when a target network requires another release.

## Reproducibility and cache rule

An input digest covers source files, generation scripts, dependency locks, exact compiler binaries or versions, and compiler settings. A command may reuse its existing output only when that digest matches its manifest **and** every recorded output hash verifies. The commands write manifests after all checks pass, so an interrupted run does not appear complete.

CI should build twice from clean work directories and compare the manifest and artifact hashes. The commands already check generated Solidity against the committed files. A mismatch blocks the artifact bundle until the source, toolchain, or generation step is reconciled.

Constructor arguments and network state belong to the later deployment specification. They change the instance initialization code and may change a predicted address, while the compiled Solidity artifact can remain the same. Deployment should consume an immutable build manifest and record the exact artifact hashes it used.

## Next milestone

Resolve the Noir SHA-256 warning, verify clean build reproducibility in CI, and then define the deployment specification against these manifests.
