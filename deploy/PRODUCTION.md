# Production protocol upgrade

Run from the reviewed Oxide production checkout after staging passes its rollout and health checks:

```sh
./deploy/prod-upgrade --dry-run
```

The release bundle is `.deploy-plans/prod/`. It must contain the exact Oxide source revision, the upgrade input, replacement evidence and a current `readiness.json`. The bundle pins every input checksum. A draft configuration is not an executable release. The command needs no wallet checkout and no wallet credentials.

Before execution, verify the AWS account identity, signer funds and nonces, peak capacity with retained fleets and replacement surge, subnet and EIP capacity, Lambda memory and concurrency, RPC access, current alarms and database recovery evidence. Review all Terraform changes. Keep the old fleets, contracts and manifest entries.

When all gates pass:

```sh
./deploy/prod-upgrade --execute
```

The upgrade applies saved plans in dependency order. It prepares contracts and isolated services before enclave approval, manifest publication and the controller and resolver cutover. The rollout is complete when every node of the desired graph is complete and unblocked. When the FPC funder of the new label is not a registration fee beneficiary, the plan is blocked and prints the `addBeneficiary` call for the domain owner; send it from the wallet side, then run the command again.

After the rollout, the wallet publishes its own profile and frontend against the published manifest. Test registration, deposit, private transfer and withdrawal from that frontend. Check settlement and service health before calling the deployment complete.

A bundle sealed before the current deployment implementation holds plans that the implementation digest refuses. Inspect the pending operations in its session and reconcile them. Move the whole bundle directory, with its session and receipts, out of `.deploy-plans/prod/` as a record. Seal a fresh bundle at that path and run the command again. A retired session left in place stops the command: it names another release bundle.

If a command fails, inspect its evidence directory and saved pending plan. Do not replace a partially applied plan or clear a release lock without checking ownership and the actual state. Before cutover, retain the old serving system. After new users or funds reach the new protocol, recovery must preserve both histories. Do not remove a funded version from the manifest.
