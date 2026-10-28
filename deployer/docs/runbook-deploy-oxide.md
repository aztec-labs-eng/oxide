# Runbook: deploy Oxide

One run of the Deploy Oxide workflow deploys one deployment: its units, its
catalog record and its manifest entry. A relayer is deployed separately. An app
needs a separate run once a relayer serves its Portal, to pass the funded
deposit smoke test.

## Before you run

```text
[ ] Deployment setup is done and the seeds are on main
[ ] L1 deployer, Portal owner and operations funder hold enough ETH
[ ] oxide-app: the name owner holds the underlying token for the smoke test
      registrationMin + registrationFee + registrationDepositFee   always
      + 1 token                                                    when a relayer serves the Portal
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
deployment_type: oxide-app          # oxide-bridge: bridge and fleet only
channel: false                      # oxide-bridge only: also add a channel; always on for oxide-app
unit_tag: <tag>                     # every unit gets <prefix>-<tag> unless overridden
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
  pre[Preflight] --> brg[Bridge]
  pre --> img[Registrar and router images]
  pre --> acc[Accounts]
  pre --> rimg[Resolver image]
  brg --> chn[Channel]
  brg --> host[Enclave build]
  host --> pcr{{Approve enclave}}
  pcr --> flt[Fleet]
  img --> flt
  brg --> nc[Name-core]
  acc --> nc
  brg --> rf[Resolver foundation]
  nc --> rop[Resolver operator]
  chn --> rop
  rf --> rop
  rimg --> rop
  flt --> cmp[Compose and check]
  chn --> cmp
  rop --> cmp
  cmp --> rev{{Approve deployment}}
  rev --> save[Save to catalog]
  save --> pub[Publish manifests]
```

An `oxide-bridge` run skips accounts, name-core and the resolver; measured
fresh runs took 46 to 49 minutes.

## 3. Approve the gates

Both gates use the `operator-review` environment.

```text
Approve enclave       Appears when the fleet's enclave image is new. Check the job summary
                      names the host release built from the commit you dispatched.
                      Approving submits the enclave's PCR0 to the Portal.

Approve deployment    Appears after "Preview deployment entry". Read the entry JSON in that
                      job's summary: unit IDs, Portal, token and warnings. Approving saves
                      the record and, with publication=manifest, publishes it.
```

Approve in the run's page on GitHub ("Review deployments"), or:

```sh
gh api "repos/{owner}/{repo}/actions/runs/<run-id>/pending_deployments"    # find the environment ID
gh api -X POST "repos/{owner}/{repo}/actions/runs/<run-id>/pending_deployments" \
  -F "environment_ids[]=<environment-id>" -f state=approved -f comment="<what you checked>"
```

## 4. Check the manifests

```sh
base=https://<domain>/v<major>/<environment>

# oxide-app
curl -s "$base/apps/current.json" | jq '{label, deploymentId, portal}'
curl -s "$base/apps/releases.json" | jq '.deployments[] | {label, deploymentId}'

# oxide-bridge
curl -s "$base/bridges/current.json" | jq '{label, deploymentId, portal}'

# deployments with a channel, for relayers
curl -s "$base/releases.json" | jq '.deployments[] | {label, portal}'
```

Expect the new deployment ID in `current.json` with a new `v<major>.<minor>.<patch>`
label, and in the environment `releases.json` under its deployment ID.

An app published before any relayer serves its Portal carries the warning
`funded-deposit-smoke-skipped` in its catalog record. Steps 5 and 6 clear it.

For `v5-dev` rehearsals only, the **Compose deployment entry** workflow accepts `skip_smoke=true` for an `oxide-app` entry. Use the existing unit receipt references, run `mode=plan`, inspect the entry, then run `mode=publish` with the same references, `skip_smoke=true` and the plan digest. Then run **Publish deployment manifest** for that entry. This skips registration, name resolution and the funded deposit smoke. Other composition checks still run. The catalog entry carries `app-smoke-skipped`; it contains no new successful smoke evidence. The public manifest keeps the full app fields but omits catalog warnings. This option does not change resolver behavior. A later publication without the option still requires valid smoke evidence.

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

## If a run fails

Fix the cause and dispatch the same inputs again. Units that finished are
reused; the run picks up where it stopped.

## Next

- [Changing a deployment](changing-a-deployment.md): what to do when a seed,
  image or contract changes.

## Related

- [Deployment setup](deployment-setup.md): seeds and checks before this run.
- [Deployment model](deployment-model.md): units, records and manifests.
