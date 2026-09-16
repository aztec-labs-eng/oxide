# End-to-end tests

## Metadata migration

`e2e_update_metadata_sipa` tests four migrations through the L1-operation relayer: current and version-2 destination schemas, each with external or refund funding. Each case starts with an existing named account and uses a fresh destination registry, controller, pool, and portal. Both deployments use one sandbox rollup. Refund cases freeze a real source portal and broadcast its unprocessed-deposit refund with the metadata deploy-and-sweep operation in one L2 transaction.

The suite checks metadata, name ownership, name-message consumption, exact fees, and deposit spending. It also generates a resolver proof and verifies the response on L1 against the destination metadata. The version-2 fixture encodes `(uint256 schemaVersion, UserRecord record, bytes32 migrationTag)`. Its state hash includes all three values. This schema is for tests only.

Install the repository prerequisites from [the root README](../../README.md), including the aztec-up release pinned in `aztec-toolchain.sh`, Node, and Yarn. Run `./bootstrap.sh` from the repository root to build the contracts, verifiers, bindings, and TypeScript workspaces. The test process needs permission to start child processes, bind local TCP ports, and write Aztec and Barretenberg caches. It starts Anvil on a port selected by the operating system and an Aztec node in the test process. No separate sandbox process is required.

Run all four scenarios from the repository root:

```sh
cd yarn-project
yarn workspace @oxide/end-to-end run test:e2e e2e_update_metadata_sipa
```

The suite uses bounded polling, checks relayer health while polling, and stops each relayer in a `finally` block. The suite teardown stops the rollup. The test runner stops Anvil.

Run the focused schema tests from the repository root:

```sh
./l1-contracts/bootstrap.sh test --match-contract MetadataV2Test
```

Normal E2E CI runs the suite under the existing workflow policy. Wallet tests cover the user-facing migration flow. Focused contract and client tests cover other consent and refund variants.
