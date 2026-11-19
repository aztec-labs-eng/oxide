# Runbook: deploy Oxide

One run of the Deploy Oxide workflow deploys one deployment: its units, its
catalog record and its manifest entry. A relayer is deployed separately. An app
needs a separate run once a relayer serves its Portal, to pass the funded
deposit smoke test.

## Before you run

```text
[ ] Deployment setup is done and the seeds are on main
[ ] The bridge factory of the run has a seed
[ ] L1 deployer, Portal owner and operations funder hold enough ETH
[ ] oxide-app: the name owner holds the fee token for the smoke test
      registrationMin + registrationFee + registration beneficiary fee   always
      + 1 token                                  when a relayer serves the fee token's Portal
[ ] No other Deploy Oxide run in this environment; runs queue per environment
```

## 1. Dispatch

```sh
gh workflow run deploy-oxide.yml --ref main \
  -f environment=<environment> \
  -f deployment_type=oxide-app \
  -f unit_tag=<tag> \
  -f publication=manifest \
  -f version_bump=patch
```

The inputs:

```yaml
environment: <environment> # the GitHub environment
deployment_type: oxide-app # oxide-bridge: bridge factory, bridge and fleet only
channel: false # oxide-bridge only: also add a channel; always on for oxide-app
unit_tag: <tag> # every unit gets <prefix>-<tag> unless overridden
bridge_ids: dai=brg-dai-v4 # oxide-app only: keep an existing bridge for a row; a row defaults to brg-<row>-<tag>
bridge_key: dai # oxide-bridge only: the key that feature seeds use for the bridge
features: sky # optional: deploy and list features; a key defaults to fea-<key>-<tag>
publication:
  manifest|plan|entry # plan:     deploy and check the units, save nothing
  # entry:    also save the deployment record
  # manifest: also publish the manifests
version_bump: patch # minor: start a new minor version label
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
  pre[Preflight] --> host[Enclave and host release]
  pre --> images[Images and resolver preparation]
  host --> predict[Factory prediction]
  predict --> tokens[Locked L2 tokens]
  pre --> broadcaster[L2 broadcaster]
  tokens --> root[Complete L1 root plan and apply]
  broadcaster --> root
  host --> root
  root --> views[Verify and publish unit views]
  views --> fleet[Fleet registration and verification]
  images --> fleet
  views --> operator[Resolver operator]
  images --> operator
  fleet --> compose[Compose and check]
  operator --> compose
  views --> compose
  compose --> approve{Approve deployment}
  approve --> entry[Save entry]
  entry --> manifests[Publish manifests]
```

The complete root includes the selected factory, accounts, channel executor, Portals, bridge periphery, features, forwarding table and name-core. It uses one state and journal. Constructor rows initialize a fresh forwarding table. Name-core's approvals precede activation. `oxide-bridge` omits the name units and resolver; its channel is optional.

Tokens bind predicted addresses before the L1 contracts exist. The root checks their locked instances at the checkpointed L2 tip before planning and before apply. Unit jobs then verify the successful root result and publish records. They send no independent L1 deployment transactions. Independent images, funding and resolver preparation can run earlier.

Use fresh dev unit IDs and a fresh deployment root workspace for the first run. Existing per-unit state is not imported automatically. The owning root workspace is recorded on each unit. Later standalone unit writers must use the complete root.

## 3. Approve the gates

```text
Approve deployment    Appears after "Preview deployment entry", in the operator-review
                      environment. Read the entry JSON in that job's summary: unit IDs, Portal,
                      token and warnings. Approving saves the record and, with
                      publication=manifest, publishes it.
```

Approve in the run's page on GitHub ("Review deployments"), or:

```sh
gh api "repos/{owner}/{repo}/actions/runs/<run-id>/pending_deployments"    # find the environment ID
gh api -X POST "repos/{owner}/{repo}/actions/runs/<run-id>/pending_deployments" \
  -F "environment_ids[]=<environment-id>" -f state=approved -f comment="<what you checked>"
```

To deploy only a bridge factory, for example before the bridges that use it:

```sh
gh workflow run bridge-factory-deploy.yml --ref main \
  -f environment=<environment> -f bridge_factory_id=bfc-<name>
```

## 4. Check the manifests

```sh
base=https://<domain>/v<major>/<environment>

# oxide-app
curl -s "$base/apps/current.json" | jq '{label, deploymentId, portals: [.bridges[].portal]}'
curl -s "$base/apps/releases.json" | jq '.deployments[] | {label, deploymentId}'

# oxide-bridge
curl -s "$base/bridges/current.json" | jq '{label, deploymentId, portals: [.bridges[].portal]}'

# deployments with a channel, for relayers
curl -s "$base/releases.json" | jq '.deployments[] | {label, portals: [.bridges[].portal]}'
```

Expect the new deployment ID in `current.json` with a new `v<major>.<minor>.<patch>`
label, and in the environment `releases.json` under its deployment ID.

An app published before any relayer serves its Portal carries the warning
`funded-deposit-smoke-skipped` in its catalog record. Steps 5 and 6 clear it.

An app whose environment holds no key of the accounts' domain owner, for example a domain owner in KMS, carries the warning `names-smoke-skipped` instead. The smoke could not register its test name, so it checked no registration, CCIP proof or funded deposit. A relayer does not clear it; the smoke runs again when a deposit-path unit moves.

## 5. Deploy a relayer

Skip this when a relayer already serves the deployment's L2. Relayers re-read
the environment `releases.json` every five minutes and pick up new Portals.

```sh
gh workflow run relayer-deploy.yml --ref main \
  -f environment=<environment> \
  -f relayer_id=rly-<name> \
  -f major_version=<major> \
  -f portal=<portal-address>
```

```yaml
relayer_id: rly-<name> # stable; it names the relayer's host, signer and state
major_version: <major> # which v<major>/<environment>/releases.json to read
portal: <portal-address> # the Portal to pin; must be in that releases.json
```

The relayer serves every listed Portal on the pinned Portal's L2. To narrow
that, set its optional policy before the run:

```sh
RELAYER_PAYOUT_TOKENS=<token>,<token> \
RELAYER_EXCLUDE_PORTALS=<portal>,<portal> \
corepack yarn deploy seed_aws_params <environment> --unit rly-<name> --kind relayer --vars-only
```

Measured runs take 11 to 14 minutes. The run ends by publishing a verified
relayer record that lists the Portals it serves.

## 6. Rerun the app for the funded deposit smoke

Dispatch the same `oxide-app` run again, with the same tag. Every unit is
reused. The smoke test now funds a deposit and checks the relayer sweeps it.
If the relayer has not seen the Portal yet, the smoke waits one five-minute
refresh first. The deployment gets a new record without the warning; its
manifest label stays the same.

## If a run fails

Fix the cause and dispatch the same complete root inputs again. The root recovers an unfinished saved plan before creating a fresh plan. Changed compiled inputs stop recovery until the original reviewed source is restored. Keep the original plan and journal. After success, unchanged resources are verified and send no new transactions. Unit publication requires the complete successful root hash.

If an Etherplan apply stopped before its transactions were complete, run the failed jobs again at the same commit and with the same inputs. The plan step finds the unfinished saved plan in the backend and makes no new plan. The apply step continues that plan. The job shows a warning with the hash of the plan.

Etherplan applies no other plan to that unit until the unfinished plan is complete. If the commit or the inputs changed, the apply step refuses the saved plan because the spec or an artifact is different (`stale-spec` or `stale-artifact`). Then run the workflow at the commit and with the inputs of the interrupted run first. The spend cap of the run (`ETHERPLAN_MAX_SPEND_WEI`) also applies to the saved plan. The job stops if more than one saved plan is unfinished.

## Next

- [Changing a deployment](changing-a-deployment.md): what to do when a seed,
  image or contract changes.

## Related

- [Deployment setup](deployment-setup.md): seeds and checks before this run.
- [Deployment model](deployment-model.md): units, records and manifests.
