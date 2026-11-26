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
  pre --> rimg[Resolver image]
  pre --> platform[TEE platform]
  pre --> rf[Resolver foundation]
  pre --> root[Prepare L2 and apply the L1 root]
  host --> root
  platform --> flt[Fleet activation]
  root --> flt
  host --> flt
  img --> flt
  root --> rop[Resolver operator]
  rf --> rop
  rimg --> rop
  root --> verify[Verify and publish fleet]
  flt --> verify
  host --> verify
  img --> verify
  pre --> cmp[Check, smoke and publish]
  root --> cmp
  verify --> cmp
  rop --> cmp
```

Resolver foundation and TEE platform provisioning start after preflight, alongside the builds and L1 root. The platform needs only the environment and fleet ID. It reads no factory, host or service record. Fleet activation starts after the platform and root succeed and the host and service images are available. The resolver operator still waits for the root, foundation and resolver image.

The root prepares and verifies the locked L2 tokens and broadcaster before it applies the complete L1 graph. That graph includes the factory, bridges, channel, name units, selected features and owner configuration calls. It publishes unit records only after the root completes. A new factory takes the PCR0 of the run's host release.

The TEE infrastructure workflow also keeps its standalone `provision` stage, which applies the platform before it activates services and hosts. Its `platform` stage applies only the platform; `activate` uses that platform and performs the existing service bootstrap, funding and host provisioning. Verification and publication remain separate.

The composition job sets up its tools once, checks the unit records and live chains, and runs a fresh smoke test when necessary. It checks the smoke evidence before it saves the entry. The `publication` input controls the writes in this job: `plan` saves only preview artifacts, `entry` also saves the catalog record, and `manifest` also publishes the public manifests. There is no separate approval job.

To deploy only a bridge factory, for example before the bridges that use it:

```sh
gh workflow run bridge-factory-deploy.yml --ref main \
  -f environment=<environment> -f bridge_factory_id=bfc-<name>
```

## 3. Check the manifests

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
`funded-deposit-smoke-skipped` in its catalog record. Steps 4 and 5 clear it.

An app whose environment holds no key of the accounts' domain owner, for example a domain owner in KMS, carries the warning `names-smoke-skipped` instead. The smoke could not register its test name, so it checked no registration, CCIP proof or funded deposit. A relayer does not clear it; the smoke runs again when a deposit-path unit moves.

## 4. Deploy a relayer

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

## 5. Rerun the app for the funded deposit smoke

Dispatch the same `oxide-app` run again, with the same tag. Every unit is
reused. The smoke test now funds a deposit and checks the relayer sweeps it.
If the relayer has not seen the Portal yet, the smoke waits one five-minute
refresh first. The deployment gets a new record without the warning; its
manifest label stays the same.

## If a run fails

Fix the cause and dispatch the same inputs again. Units that finished are
reused; the run picks up where it stopped.

If an Etherplan apply stopped before its transactions were complete, run the failed jobs again at the same commit and with the same inputs. The plan step finds the unfinished saved plan in the backend and makes no new plan. The apply step continues that plan. The job shows a warning with the hash of the plan.

The L1 root uses project `deployment` and workspace `<environment>`. Etherplan applies no other plan to that environment root until the unfinished plan is complete. A different public deployment ID does not bypass that recovery boundary. If the commit or the inputs changed, the apply step refuses the saved plan because the spec or an artifact is different (`stale-spec` or `stale-artifact`). Then run the workflow at the commit and with the inputs of the interrupted run first. The spend cap of the run (`ETHERPLAN_MAX_SPEND_WEI`) also applies to the saved plan. The job stops if more than one saved plan is unfinished.

Withdrawal pricing, migration configuration and forwarding-row writes are calls of the root plan. Review them with the contract deployments. Their settled transactions come from root state; do not run separate owner scripts during recovery. Keep the interrupted run’s inputs so its allowed before values stay the same.

## Next

- [Changing a deployment](changing-a-deployment.md): what to do when a seed,
  image or contract changes.

## Related

- [Deployment setup](deployment-setup.md): seeds and checks before this run.
- [Deployment model](deployment-model.md): units, records and manifests.
