# Nightly deployment

The Deploy nightly workflow (`.github/workflows/deploy-nightly.yml`) deploys one app (`oxide-app`) of each environment that has a nightly deployment every night, with no operator. Each environment deploys from the head of the branch that its profile names. It uses the same Deploy Oxide run as a manual deployment. Only the choice of unit IDs is automatic.

A unit keeps its ID while its fixed values stay the same (see [Deployment model](deployment-model.md#links)). When a change in the code or in a seed changes a fixed value, the unit and the units fixed to it get new IDs. Other changes give new revisions under the same IDs.

## Set up an environment

1. Add `sharedSeeds` and a `nightly` object to the profile `environments/profiles/<environment>.json`:

   ```jsonc
   "sharedSeeds": true,              // an ID <seed name>-<label> reads <seed name>.json (see Shared seeds)
   "nightly": {
     "branch": "main",               // the branch that the schedule deploys
     "features": ["sky"]             // the feature keys of the app; can be empty
   }
   ```

2. Write the seeds without a tag, with the same contents as for a manual deployment (see [Deployment setup](deployment-setup.md)): `bfc`, `ftb`, `brg-<row>` for each row of `ftb`, `fea-<key>`, `nc`, and `acc` if the accounts adopt existing contracts. A feature seed binds forwarding-table rows, as for a manual deployment.
3. Let CI deploy from the branch: add `refs/heads/<branch>` to `ciAllowedRefs` in the profile and apply the root Terraform (see [Environment setup](environment-setup.md)). Also allow the branch in the deployment branches of the GitHub environment.
4. Merge the profile and the seeds to the branch, and the profile to `main`. A schedule runs only on `main`: at 02:00 UTC the workflow reads the profiles on `main` and starts one run for each environment with a `nightly` object, on its branch. That run reads the profile and the seeds of the branch.

## What one night does

1. **Host release:** the workflow builds the enclave and publishes the host release, which gives the PCR0.
2. **Plan:** the workflow builds the contracts of every unit and runs `plan_nightly_ids`. The command chooses each unit ID (see below), and writes the Deploy Oxide inputs to the step summary.
3. **Deploy:** the workflow calls Deploy Oxide with those IDs, and publishes the manifests. Deploy Oxide builds the host release again. The build is reproducible, so it has the PCR0 of the plan; if it has another, the run stops before it deploys.

The L1 root always uses project `deployment` and the environment workspace. A new nightly deployment ID does not open another state. Retained units keep their proofs; new unit mixers replace their stable roles in the same state. Existing deployment-scoped states require a separate operator migration.

A failed night changes no ID by itself. The next night plans the same IDs from the same code and seeds, and the deployer continues from the records that the failed night wrote.

## How the plan chooses the IDs

Each unit gets the ID `<seed name>-<digest>`. The digest is the first 8 hexadecimal characters of the SHA-256 of its fixed inputs:

| Unit | Fixed inputs |
| --- | --- |
| Bridge factory | The PCR0, the creation code of each contract that `etherplan/modules/bridge-factory` deploys (this includes the Portal code), and the `deployment` section of the seed |
| Bridge | Its bridge factory, the `deployment` and `token` sections of its seed, and the class ID of the L2 token |
| Fleet | Its bridge factory |
| Channel | The rollup version, the creation code of the L1 executor, and the class ID of the L2 broadcaster |
| Feature | Its project, its rollup version, and its bridges |
| Forwarding table | The creation code of the table, the rollup version, and the bridge and the fees of each row |
| Accounts | The name owner, the domain owner, and the accounts seed when the accounts adopt existing contracts |
| Name-core | Its accounts and its initial beneficiary, the name owner |
| Resolver operator | Its accounts and the operator address |
| Deployment | Its accounts, its bridges and its features |

The forwarding table and the deployment can grow:

- The current table stays when the live table runs the code of the build, and the run only adds rows or intents to it.
- The current deployment stays when the run only adds bridges or features to it.

Code digests keep the earlier artifact keys when sources move into modules. A source move with unchanged creation code does not change a unit ID.

The plan reads the current deployment from the `current.json` manifest of the apps.

New accounts are new name contracts, so the names registered on the earlier accounts stay there. Rotate the name owner, the domain owner or the operator only when the environment can start with new names.

The policies of a bridge, the variables of a feature, and the beneficiary row of the table are not fixed. A change to one of them gives a new revision under the same ID.

## Shared seeds

In an environment whose profile sets `sharedSeeds`, a unit ID is its seed name and a label, `<seed name>-<label>`, and the unit reads the seed of its seed name. For example, `bfc-0a1b2c3d` reads `bridge-factories/bfc.json`, and `brg-dai-0a1b2c3d` reads `bridges/brg-dai.json`. Every ID of one seed reads the same file, so a new ID needs no new seed. The nightly plan sets the label to the digest; a manual run can use any label without `-`, such as `bfc-test`. In an environment without `sharedSeeds`, every ID reads the seed of its own ID.

A seed file does not name other units. The run gives the bridge factory of each bridge and the bridge of each row, so the published seeds and the records name the unit IDs of the run.

## Limits

- The first night after you add the `nightly` object gives every unit a new ID, because the earlier IDs have no digest. Users then get new deposit addresses and new accounts.
- Accounts that adopt existing contracts get a new ID when a fixed value changes, as other units do. The new name-core then cannot take over the NameRegistry from the name-core of the earlier accounts, and the run stops. Use accounts that deploy their own contracts in a nightly environment.
- A unit that gets a new ID is not removed. The earlier fleet keeps its AWS resources until you remove them.
- When the plan misses a fixed input, the deployer stops the run with the error that the value is fixed for the ID. Add the input to `plan_nightly_ids`.

## Related

- [Runbook: deploy Oxide](runbook-deploy-oxide.md): the run that the nightly workflow calls.
- [Changing a deployment](changing-a-deployment.md): which changes need a new ID.
