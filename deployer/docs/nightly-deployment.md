# Nightly deployment

The Deploy nightly workflow (`.github/workflows/deploy-nightly.yml`) deploys one deployment of an environment from the head of `main` every night, with no operator. It uses the same Deploy Oxide run as a manual deployment. Only the choice of unit IDs is automatic.

A unit keeps its ID while its fixed values stay the same (see [Deployment model](deployment-model.md#links)). When a change in the code or in a seed changes a fixed value, the unit and the units fixed to it get new IDs. Other changes give new revisions under the same IDs.

## Set up an environment

1. Add a `nightly` object to the profile `environments/profiles/<environment>.json`:

   ```jsonc
   "nightly": {
     "deploymentType": "oxide-app",  // or oxide-bridge
     "seedTag": "dev",               // 1 to 15 characters; the seeds have names from this tag
     "features": ["sky"]             // optional: feature keys
     // "channel": true              // oxide-bridge only: also add a channel
   }
   ```

2. Write the seeds with names from the seed tag, as for a manual deployment (see [Deployment setup](deployment-setup.md)): `bfc-<tag>`, `brg-<row>-<tag>` for each row of `ftb-<tag>` (an oxide-bridge has one `brg-<tag>`), `fea-<key>-<tag>`, `nc-<tag>`, and `acc-<tag>` if the accounts adopt existing contracts. A feature seed binds forwarding-table rows, as for a manual deployment. An oxide-bridge nightly deployment takes no features.
3. Let CI deploy from `main`: add `refs/heads/main` to `ciAllowedRefs` in the profile and apply the root Terraform (see [Environment setup](environment-setup.md)). Also add `main` to the deployment branches of the GitHub environment.
4. Add the environment to the `schedule` of the workflow. The schedule deploys `v6-dev`.

## What one night does

1. **Host release:** the workflow builds the enclave and publishes the host release, which gives the PCR0.
2. **Plan:** the workflow builds the contracts of every unit and runs `plan_nightly_ids`. The command chooses each unit ID (see below), and writes the Deploy Oxide inputs to the step summary.
3. **Deploy:** the workflow calls Deploy Oxide with those IDs, the seed aliases and the host release, and publishes the manifests.

A failed night changes no ID by itself. The next night plans the same IDs from the same code and seeds, and the deployer continues from the records that the failed night wrote.

## How the plan chooses the IDs

A unit that can need a new ID gets the ID `<seed name>-<digest>`. The digest is the first 8 hexadecimal characters of the SHA-256 of its fixed inputs:

| Unit | Fixed inputs |
| --- | --- |
| Bridge factory | The PCR0, the creation code of each contract that `etherplan/bridge-factory` deploys (this includes the Portal code), and the `deployment` section of the seed |
| Bridge | Its bridge factory, the `deployment` and `token` sections of its seed, and the class ID of the L2 token |
| Fleet | Its bridge factory |
| Channel | The rollup version, the creation code of the L1 executor, and the class ID of the L2 broadcaster |
| Feature | Its project, its rollup version, and its bridges |
| Forwarding table | The creation code of the table, the rollup version, and the bridge and the fees of each row |
| Deployment | Its bridges and its features |

The forwarding table and the deployment can grow:

- The current table stays when the live table runs the code of the build, and the run only adds rows or intents to it.
- The current deployment stays when the run only adds bridges or features to it.

The plan reads the current deployment from the `current.json` manifest of the deployment type.

The accounts, name-core and resolver operator keep the IDs `acc-<tag>`, `nc-<tag>` and `rop-<tag>`. A build does not change their fixed values.

The policies of a bridge, the variables of a feature, and the beneficiary row of the table are not fixed. A change to one of them gives a new revision under the same ID.

## Seed aliases

A unit with a digest in its ID reads the seed of its seed name. Deploy Oxide and the unit workflows take the input `seed_aliases`: a list of `<unit ID>=<seed name>` pairs, separated by commas. With an alias, the unit reads `<seed name>.json` in place of `<unit ID>.json`.

A seed file does not name other units. The run gives the bridge factory of each bridge and the bridge of each row, so the published seeds and the records name the unit IDs of the run. A run without `seed_aliases` reads every seed under its own ID, as before.

## Limits

- The first night after you add the `nightly` object gives every unit with a digest a new ID, because the earlier IDs have no digest. Users then get new deposit addresses.
- A unit that gets a new ID is not removed. The earlier fleet keeps its AWS resources until you remove them.
- When the plan misses a fixed input, the deployer stops the run with the error that the value is fixed for the ID. Add the input to `plan_nightly_ids`.

## Related

- [Runbook: deploy Oxide](runbook-deploy-oxide.md): the run that the nightly workflow calls.
- [Changing a deployment](changing-a-deployment.md): which changes need a new ID.
