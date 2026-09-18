# Production adoption and protocol upgrade

Run from the reviewed Oxide production checkout after staging passes its rollout and health checks:

```sh
./deploy/prod-adopt --dry-run
./deploy/prod-upgrade --dry-run
```

The release bundle is `.deploy-plans/prod/`. It must contain the exact wallet and Oxide source revisions, adoption and upgrade inputs, historical artifacts, profile snapshots, replacement evidence and a current `readiness.json`. The bundle pins every input checksum. A draft configuration is not an executable release.

Before execution, verify both AWS account identities, signer funds and nonces, peak capacity with retained fleets and replacement surge, subnet and EIP capacity, Lambda memory and concurrency, RPC access, current alarms and database recovery evidence. Review all Terraform changes. Keep the old fleets, contracts, profile versions and account database. Pin the current browser RPC checksum and verify it during the build.

Publish the reviewed wallet source through the existing Release Prod approval with `release_mode=desired`. Use its immutable `vX.Y.Z-desired` tag in both desired files. The source must already be on `next`. Do not create a legacy full-deployment tag for this rollout.

When all gates pass:

```sh
./deploy/prod-adopt --execute
```

Check existing-passkey unlock, recovery of the same account in a clean browser, names and account addresses, existing balances, an existing exit and historical paylinks. Confirm that an old browser tab still works. Then run:

```sh
./deploy/prod-upgrade --execute
```

The upgrade verifies adoption, runs the three mainnet fork registration checks, and applies saved plans in dependency order. It prepares contracts and isolated services before enclave approval, manifest publication, controller/resolver cutover and wallet promotion. The fork is a local rehearsal; the approved live upgrade uses Ethereum and Aztec mainnet.

After promotion, repeat the account continuity checks and test registration, deposit, private transfer and withdrawal. Test an old deposit address after the switch. Check settlement and service health before calling the deployment complete.

If a command fails, inspect its evidence directory and saved pending plan. Do not replace a partially applied plan or clear a release lock without checking ownership and the actual state. Before cutover, retain the old serving system. After new users or funds reach the new protocol, recovery must preserve both histories. Do not restore the account database to roll back a frontend, and do not remove a funded version from the profile.
