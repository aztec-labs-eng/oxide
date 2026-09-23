# End-to-end tests

## Metadata migration

`e2e_update_metadata_sipa` tests six settled migrations and one unsettleable migration between distinct rollup versions through the L1-operation relayer. The six settled cases are: current and version-2 destination schemas, each with the three funding and source-deposit combinations below. Two Aztec nodes run against separate rollup contracts and inboxes on one L1. The suite impersonates Governance and adds the destination rollup to the source Aztec Registry, as a production rollup upgrade does. The source rollup is then not canonical, so an account that is not the owner freezes each source portal. The name portal resolves the destination inbox through this shared Aztec Registry. Each case keeps the account's name in the shared NameRegistry and uses a new destination controller and portal. The current-schema cases keep the source metadata registry in place, as production does. The update replaces the source record, so its expected state hash is the hash of the source record, and the resolver operator entry moves to the destination portal. The version-2 cases use a new metadata registry and create the record and the operator entry there.

| Migration funding | Source deposit | Expected source funds after migration             |
| ----------------- | -------------- | ------------------------------------------------- |
| External          | No             | Zero; the account has only its registration state |
| External          | Yes            | Unchanged; migration does not use a refund        |
| Refund            | Yes            | Refunded to the destination metadata SIPA         |

The cases cover the user flows in [Metadata updates](../../engineering-design-docs/l1_user_account_management.md#metadata-updates). They check that metadata migration does not depend on the source balance or a source refund.

Refund funding requires a source deposit. Cases with a source deposit create and prove a private note before the source portal is frozen. Refund cases send the frozen-note refund to the destination metadata SIPA. Both L1 operations are broadcast in one transaction on the destination rollup. External cases fund the SIPA directly on L1 and broadcast only the metadata operation. The sweep waits for the SIPA balance before execution.

A seventh case funds the SIPA with only the sweep fee. The sweep reverts after the metadata write and the name notification. The case sends this sweep on L1 and checks that the source record is unchanged and that no notification or deposit remains. The relayer drops the operation after its simulations revert. The owner then recovers the funds with `recoverERC20` and a signature from the account.

The suite checks that the source and destination rollup versions differ and that the new metadata, name notification, and deposit use the destination. One case also verifies the destination resolver response; the resolver suite covers proof generation and resolution on their own. It checks unchanged name ownership, exact fees, and spending on the destination rollup. The version-2 cases also check unchanged source metadata. The recipient finds the destination deposit from the SIPA notification and claims it with the notified salt. One case also sends two forged notifications, one with a wrong salt and one with a wrong intent hash. The recipient finds no deposit from them, and the wrong salt cannot claim the real deposit. The source rollup produces no new blocks during settlement. The version-2 fixture encodes `(uint256 schemaVersion, UserRecord record, bytes32 migrationTag)`. Its state hash includes all three values. This schema is for tests only. Metadata schema changes are tested across rollups; transfers within one rollup use the deposit and withdrawal suites.

Install the repository prerequisites from [the root README](../../README.md), including the aztec-up release pinned in `aztec-toolchain.sh`, Node, and Yarn. Run `./bootstrap.sh` from the repository root to build the contracts, verifiers, bindings, and TypeScript workspaces. The test process needs permission to start child processes, bind local TCP ports, and write Aztec and Barretenberg caches. It starts Anvil on a port selected by the operating system and two Aztec nodes in the test process. No separate sandbox process is required.

Run all seven tests from the repository root:

```sh
cd yarn-project
yarn workspace @oxide/end-to-end run test:e2e e2e_update_metadata_sipa
```

The suite uses bounded polling, checks relayer health while polling, and stops each relayer in a `finally` block. The suite teardown stops the destination rollup first, then the source rollup. The source teardown also stops Anvil.

Run the focused schema tests from the repository root:

```sh
./l1-contracts/bootstrap.sh test --match-contract MetadataV2Test
```

Normal E2E CI runs the suite under the existing workflow policy. Wallet tests cover the user-facing migration flow. Focused contract and client tests cover other consent and refund variants.
