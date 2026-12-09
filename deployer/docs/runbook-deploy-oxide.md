# Runbook: deploy Oxide

One run of the Deploy Oxide workflow deploys the bridges of one root and their fleet, the deployment record and its entry in the bridges files.

## Before you run

```text
[ ] Deployment setup is done and the seeds are on main
[ ] The bridge factory of the run has a seed
[ ] L1 deployer, Portal owner and operations funder hold enough ETH
[ ] No other Deploy Oxide run in this environment; runs queue per environment
```

## 1. Dispatch

```sh
gh workflow run deploy-oxide.yml --ref main \
  -f environment=<environment> \
  -f unit_tag=<tag> \
  -f bridges=dai,susds \
  -f publication=manifest \
  -f version_bump=patch
```

The inputs:

```yaml
environment: <environment>          # the GitHub environment
unit_tag: <tag>                     # every unit gets <prefix>-<tag> unless overridden
bridges: dai,susds=brg-susds-v4     # the bridge keys; a key defaults to brg-<key>-<tag>
bridge_factory_id: bfc-<name>       # optional; defaults to bfc-<tag>
fleet_id: flt-<name>                # optional; defaults to flt-<tag>
deployment_id: dep-<name>           # optional; defaults to dep-<tag>
publication: manifest|plan|entry    # plan:     deploy and check the units, save nothing
                                    # entry:    also save the deployment record
                                    # manifest: also publish the bridges files
version_bump: patch                 # minor: start a new minor version label
```

`plan` is not a dry run. It deploys every unit; only the deployment record and
the manifests wait.

Follow the run:

```sh
gh run list --workflow deploy-oxide.yml --limit 1
gh run watch <run-id>
```

## 2. What runs

Each arrow points from a job to one that waits for it.

```mermaid
flowchart LR
  pre[Preflight] --> host[Enclave build]
  pre --> img[Registrar and router images]
  pre --> platform[TEE platform]
  pre --> root[Prepare L2 and apply the L1 root]
  host --> root
  platform --> flt[Fleet activation]
  root --> flt
  host --> flt
  img --> flt
  root --> verify[Verify and publish fleet]
  flt --> verify
  host --> verify
  img --> verify
  root --> cmp[Check and publish]
  verify --> cmp
```

TEE platform provisioning starts after preflight, alongside the builds and the L1 root. The platform needs only the environment and fleet ID. It reads no factory, host or service record. Fleet activation starts after the platform and root succeed and the host and service images are available.

The root prepares and verifies the locked L2 tokens before it applies the complete L1 graph. That graph includes the factory, the bridges and the owner calls that set the prover subsidies. It publishes unit records only after the root completes. A new factory takes the PCR0 of the run's host release.

The TEE infrastructure workflow also keeps its standalone `provision` stage, which applies the platform before it activates services and hosts. Its `platform` stage applies only the platform; `activate` uses that platform and performs the existing service bootstrap, funding and host provisioning. Verification and publication remain separate.

The composition job checks the unit records and live chains, then saves the entry. The `publication` input controls the writes in this job: `plan` saves only preview artifacts, `entry` also saves the catalog record, and `manifest` also publishes the bridges files. There is no separate approval job.

## 3. Check the manifests

```sh
base=https://<domain>/v<major>/<environment>
curl -s "$base/bridges/current.json" | jq '{label, deploymentId, portals: [.bridges[] | {key, portal}]}'
curl -s "$base/bridges/releases.json" | jq '.deployments[] | {label, deploymentId, deploymentType}'
```

Expect the new deployment ID in `current.json` with a new `v<major>.<minor>.<patch>` label. The bridge views of the app deployments from before the split stay in `releases.json` with their labels.

## If a run fails

Fix the cause and dispatch the same inputs again. Units that finished are
reused; the run picks up where it stopped.

If an Etherplan apply stopped before its transactions were complete, run the failed jobs again at the same commit and with the same inputs. The plan step finds the unfinished saved plan in the backend and makes no new plan. The apply step continues that plan. The job shows a warning with the hash of the plan.

The L1 root uses project `deployment` and workspace `<environment>` by default. With `splitDeploymentWorkspaces: true` in the environment profile, it uses `<environment>__<deployment ID>`. Only `global-dev` enables the setting. Etherplan applies no other plan to that workspace until the unfinished plan is complete. Keep the profile setting, deployment ID and all unit IDs unchanged during recovery. See [Deployment model](deployment-model.md) for split deployment IDs and scope selection. If the commit or the inputs changed, the apply step refuses the saved plan because the spec or an artifact is different (`stale-spec` or `stale-artifact`). Then run the workflow at the commit and with the inputs of the interrupted run first. The spend cap of the run (`ETHERPLAN_MAX_SPEND_WEI`) also applies to the saved plan. The job stops if more than one saved plan is unfinished.

The prover subsidy of each bridge is set by a call of the root plan. Review it with the contract deployments. Its settled transaction comes from root state; do not run separate owner scripts during recovery.

When the state of the environment holds a resource that the root does not declare, such as the gadgets of a bridge from before the split, the plan retires it. A retirement removes the record from the state and keeps the contract on the L1, and it sends no transaction. A run retires the resources of every unit that it omits from the root, so name every bridge of the environment in `bridges`. See [Deployment model](deployment-model.md).

## Next

- [Changing a deployment](changing-a-deployment.md): what to do when a seed,
  image or contract changes.

## Related

- [Deployment setup](deployment-setup.md): seeds and checks before this run.
- [Deployment model](deployment-model.md): units, records and manifests.
