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
environment: <environment>          # the GitHub environment
deployment_type: oxide-app          # oxide-bridge: bridge factory, bridge and fleet only
channel: false                      # oxide-bridge only: also add a channel; always on for oxide-app
unit_tag: <tag>                     # every unit gets <prefix>-<tag> unless overridden
bridge_ids: dai=brg-dai-v4          # oxide-app only: keep an existing bridge for a row; a row defaults to brg-<row>-<tag>
bridge_key: dai                     # oxide-bridge only: the key that feature seeds use for the bridge
features: sky                       # optional: deploy and list features; a key defaults to fea-<key>-<tag>
publication: manifest|plan|entry    # plan:     deploy and check the units, save nothing
                                    # entry:    also save the deployment record
                                    # manifest: also publish the manifests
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
  pre --> acc[Accounts]
  pre --> rimg[Resolver image]
  host --> bfc[Bridge factory]
  bfc --> brg[Bridges, one at a time]
  bfc --> chn[Channel]
  bfc --> flt[Fleet]
  host --> flt
  img --> flt
  brg --> ftb[Forwarding table]
  ftb --> nc[Name-core]
  brg --> nc
  acc --> nc
  chn --> nc
  bfc --> rf[Resolver foundation]
  nc --> rop[Resolver operator]
  ftb --> rop
  chn --> rop
  rf --> rop
  rimg --> rop
  brg --> fea[Features, one at a time]
  fea --> cmp
  brg --> cmp[Compose and check]
  flt --> cmp
  chn --> cmp
  rop --> cmp
  cmp --> rev{{Approve deployment}}
  rev --> save[Save to catalog]
  save --> pub[Publish manifests]
```

An app deploys the bridge of each row of its name-core seed. Then the forwarding table deploys and sets its beneficiary. Name-core then writes the row of each token on the table for the SIPA factories that it pins, deploys those factories, adds the fee token's FPC funder as a registration beneficiary and deploys the deposit subsidy of each row. The bridge factory step deploys the factory that the bridge seeds name. It is skipped when that factory already has a record with the PCR0 of the run's enclave build; a record with another PCR0 stops the run. A new factory deploys its TeeRegistry with the PCR0 of the host release that the run built.

An `oxide-bridge` run deploys one bridge and skips accounts, name-core, the forwarding table and the resolver.

A feature binds the current revisions of its bridges, so the features deploy after the bridges. A run without `features` skips them.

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
relayer_id: rly-<name>        # stable; it names the relayer's host, signer and state
major_version: <major>        # which v<major>/<environment>/releases.json to read
portal: <portal-address>      # the Portal to pin; must be in that releases.json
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

## 7. Move the ENS record when the Resolver moves

Skip this when the run kept the Resolver. The ENS record names one Resolver, and the gateway answers only for the Resolver of its name-core. When a run deploys a new Resolver, ENS resolution stops when the operator job applies the new gateway runtime, and it stays down until you move the ENS record. The operator job prints a warning in its log and in the run summary when the Resolver moves. [Changing a deployment](changing-a-deployment.md#at-a-glance) lists the changes that move it.

Do this step immediately after step 4. The command refuses until the public manifest names the deployment and the `NameRegistry` names the new Resolver.

```jsonc
// ens-cutover.json
{
  "signer": "<owner of the ENS name>",
  "deploymentId": "dep-<tag>",
  "majorVersion": "<major>",
  "expectedLabel": "v<major>.<minor>.<patch>",   // the label of the deployment in apps/current.json
  "domain": "<ENS name>",
  "registry": "<ENS registry>",
  "registryVersion": 1,
  "expectedResolver": "<Resolver that the ENS record names now>"
}
```

```sh
export TARGET_ENVIRONMENT=<environment> ETH_RPC_URL=<L1 RPC URL> RELEASE_BUCKET=<release bucket>
corepack yarn deploy ens_cutover ens-cutover.json <ignored output dir>                  # dry run
corepack yarn deploy ens_cutover ens-cutover.json <ignored output dir> --write --key-secret <secret ID>
```

The command sets the ENS record to the deployment's Resolver, and writes the ENS name to the catalog entry and the public manifests.

## If a run fails

Fix the cause and dispatch the same inputs again. Units that finished are
reused; the run picks up where it stopped.

If an Etherplan apply stopped before its transactions were complete, run the failed jobs again at the same commit and with the same inputs. The plan step finds the unfinished saved plan in the backend and makes no new plan. The apply step continues that plan. The job shows a warning with the hash of the plan.

Etherplan applies no other plan to that unit until the unfinished plan is complete. If the commit or the inputs changed, the apply step refuses the saved plan because the spec or an artifact is different (`stale-spec` or `stale-artifact`). Then run the workflow at the commit and with the inputs of the interrupted run first. The spend cap of the run (`ETHERPLAN_MAX_SPEND_WEI`) also applies to the saved plan. The job stops if more than one saved plan is unfinished.

## Next

- [Changing a deployment](changing-a-deployment.md): what to do when a seed,
  image or contract changes.

## Related

- [Deployment setup](deployment-setup.md): seeds and checks before this run.
- [Deployment model](deployment-model.md): units, records and manifests.
