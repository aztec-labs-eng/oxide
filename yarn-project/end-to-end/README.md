# End-to-end tests

## Metadata migration

`e2e_update_metadata_sipa` migrates the metadata of a name through the L1-operation relayer: from a frozen source rollup to a new rollup, and from an earlier deployment to a new deployment on the same rollup. It covers the user flows in [Metadata updates](../../engineering-design-docs/l1_user_account_management.md#metadata-updates).

Install the prerequisites in [the root README](../../README.md). Run `./bootstrap.sh` from the repository root to build the contracts, verifiers, bindings, and TypeScript workspaces. The test process needs permission to start child processes, bind local TCP ports, and write Aztec and Barretenberg caches. It starts Anvil on a port selected by the operating system and two Aztec nodes in the test process. No separate sandbox process is required.

Run the suite from the repository root:

```sh
cd yarn-project
yarn workspace @oxide/end-to-end run test:e2e e2e_update_metadata_sipa
```

Run the focused schema tests from the repository root:

```sh
./l1-contracts/bootstrap.sh test --match-contract MetadataV2Test
```
