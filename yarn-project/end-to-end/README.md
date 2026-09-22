# End-to-end tests

## Metadata migration

`e2e_update_metadata_sipa` tests six settled migrations and one unsettleable migration between distinct rollup versions through the L1-operation relayer. The six settled cases are: current and version-2 destination schemas, each with the three funding and source-deposit combinations below. Two Aztec nodes run against separate rollup contracts and inboxes on one L1. Each case keeps the account's name in the shared NameRegistry and uses a fresh destination metadata registry, controller, pool, and portal.

| Migration funding | Source deposit | Expected source funds after migration             |
| ----------------- | -------------- | ------------------------------------------------- |
| External          | No             | Zero; the account has only its registration state |
| External          | Yes            | Unchanged; migration does not use a refund        |
| Refund            | Yes            | Refunded to the destination metadata SIPA         |

The two main user flows are a frozen refund when a source deposit exists and external funding when no source deposit exists. External funding with an existing source deposit covers an edge case: the user updates metadata now and recovers the old funds separately later. These cases check that metadata migration does not depend on the source balance or a source refund.

Refund funding requires a source deposit. Cases with a source deposit create and prove a private note before the source portal is frozen. Refund cases send the frozen-note refund to the destination metadata SIPA. Both L1 operations are broadcast in one transaction on the destination rollup. External cases fund the SIPA directly on L1 and broadcast only the metadata operation. The sweep waits for the SIPA balance before execution.

A seventh case moves the metadata registry pointer after the owner signs, which strands the registry the intent committed. The relayer drops the operation, no step of the update lands, and a later sweep of the same intent settles it, so the funding stays recoverable.

The suite checks that the source and destination rollup versions differ and that the new metadata, name notification, and deposit use the destination. One case also verifies the destination resolver response; the resolver suite covers proof generation and resolution on their own. It checks unchanged source metadata and name ownership, exact fees, and spending on the destination rollup. The source rollup produces no new blocks during settlement. The version-2 fixture encodes `(uint256 schemaVersion, UserRecord record, bytes32 migrationTag)`. Its state hash includes all three values. This schema is for tests only. Metadata schema changes are tested across rollups; transfers within one rollup use the deposit and withdrawal suites.

Install the repository prerequisites from [the root README](../../README.md), including the aztec-up release pinned in `aztec-toolchain.sh`, Node, and Yarn. Run `./bootstrap.sh` from the repository root to build the contracts, verifiers, bindings, and TypeScript workspaces. The test process needs permission to start child processes, bind local TCP ports, and write Aztec and Barretenberg caches. It starts Anvil on a port selected by the operating system and two Aztec nodes in the test process. No separate sandbox process is required.

Run all six scenarios from the repository root:

```sh
cd yarn-project
yarn workspace @oxide/end-to-end run test:e2e e2e_update_metadata_sipa
```

The suite uses bounded polling, checks relayer health while polling, and stops each relayer in a `finally` block. The suite teardown stops both rollups, with the destination stopped before the source that owns Anvil. The test runner stops Anvil.

Run the focused schema tests from the repository root:

```sh
./l1-contracts/bootstrap.sh test --match-contract MetadataV2Test
```

Normal E2E CI runs the suite under the existing workflow policy. Wallet tests cover the user-facing migration flow. Focused contract and client tests cover other consent and refund variants.
