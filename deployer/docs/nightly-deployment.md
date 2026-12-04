# Nightly deployment

The Deploy nightly workflow (`.github/workflows/deploy-nightly.yml`) deploys each environment whose profile has a `nightly` block every night at 01:00 UTC, with no operator. It deploys the head of the branch that the block names, with the same Deploy Oxide run as a manual deployment, and publishes the bridges files with `publication: manifest`. Clients such as zk.money find the deployment through `bridges/current.json`.

## Set up an environment

1. Add a `nightly` block to the profile `environments/profiles/<environment>.json`:

   ```jsonc
   "nightly": {
     "branch": "main",              // the branch that the schedule deploys
     "unitTag": "nightly1",         // the shared tag of the unit IDs
     "bridges": ["dai", "susds"]    // the bridge keys of the root
   }
   ```

2. Write the seeds of the units, as for a manual deployment (see [Deployment setup](deployment-setup.md)). With `sharedSeeds`, the seeds have names without a label: `bfc` and `brg-<key>` for each bridge key. The unit tag must not contain `-`.
3. Let CI deploy from the branch: add `refs/heads/<branch>` to `ciAllowedRefs` in the profile, apply the root Terraform (see [Environment setup](environment-setup.md)), and allow the branch in the deployment branches of the GitHub environment.
4. Merge the profile and the seeds to the branch, and the profile to `main`. A schedule runs only on `main`: the workflow reads the profiles on `main` and starts one run for each environment with a `nightly` block, on its branch. That run reads the profile and the seeds of the branch.

## Fixed unit IDs

Each unit gets the default ID of the unit tag: `bfc-<tag>`, `brg-<key>-<tag>`, `flt-<tag>` and `dep-<tag>`. A night with no change to a fixed value deploys a new revision under the same IDs, or nothing. A failed night changes no ID, and the next night continues from the records that the failed night wrote.

A change to a value that is fixed for an ID stops the run with the error that the value is fixed for the ID (see [Changing a deployment](changing-a-deployment.md)). For example, a new PCR0 or new Portal code does this. Then the environment needs a new tag, and `bridges/current.json` names the new deployment after the next night. The earlier fleet keeps its AWS resources until you remove them.

A new tag does not yet replace the bridges of the earlier tag in the root state. The Portal module has no mixer, so the plan reports a conflict on each Portal role and on the bridge roles that read it, and the run stops before it signs. Until the root can replace those roles, remove them from the state of the environment before the run with the new tag.

## Notices

When a run fails, the workflow sends a notice to the Oxide alerts channel through the repository secret `OXIDE_ALERTS_SLACK_WEBHOOK_URL`.
