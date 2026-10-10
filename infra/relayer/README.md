# Relayer AWS infrastructure

The environment root owns the shared network, releases bucket, relayer ECR repository and state bucket. Each relayer ID has separate foundation and runtime Terraform state, a signer secret, one private EC2 host and one protected encrypted gp3 state volume. The foundation creates the no-ingress host security group, log group and secret containers. Runtime reads that foundation's outputs and creates the host, nonsecret release parameter, IAM and alarms. Neither root reads resolver state.

One process follows one Aztec node and one L2. Deploy at least one relayer ID for each L2 that needs service. Several IDs may serve the same L2 or Portal, with independent signers and SQLite state; they can race to submit the same operation. Concurrent replicas sharing one ID and volume are unsupported. The Terraform state key is `relayer/<environment>/<relayer_id>/{foundation,runtime}/terraform.tfstate`; changing the pinned Portal is a runtime redeploy under the same ID, while the ID remains the protected state identity.

## Public inputs and selection

The [deploy workflow](../../.github/workflows/relayer-deploy.yml) takes an environment, relayer ID, major version and pinned Portal. `relayer_prepare` builds `https://<profile-domain>/v<major>/<environment>/releases.json` and requires the Portal in that schema v4 list. It selects the Aztec node parameter for the pinned entry's rollup version. `relayer_check_inputs` checks that the node reports that version and validates the chain, Portal, channel contracts, enclave route, advertised payout token and priceability for every selected entry.

The optional per-ID SSM inputs `RELAYER_PAYOUT_TOKENS` and `RELAYER_EXCLUDE_PORTALS` become the recorded selection policy. Without a payout list, each worker accepts its entry's advertised token. With one, entries whose advertised token is absent are skipped and all selected workers accept the listed tokens. Excluded Portals get no worker. The pinned entry follows the same worker policy, but its `fpc-funding` and `epoch-proofs` modes still follow the pin. Re-pinning or changing policy updates the release parameter on redeploy; there are no bridge, channel or fleet receipt inputs. The host does not fetch catalog receipts or need catalog permissions.

The release parameter contains the immutable image URI, manifest URL, pinned Portal and policy. The selected node parameter is separate host bootstrap configuration. The host's `relayer-prepare.mjs` writes `OXIDE_DEPLOYMENT_ENV_MANIFEST_URL`, `OXIDE_PORTAL` and optional policy variables into root-only `runtime.env`. It gets the node URL from per-L2 SSM and shared L1 RPC, signer and API credentials from Secrets Manager. It does not create a `/receipts` mount. A credential-free HTTPS manifest URL is required on the host.

## Deploy

Apply the environment root before deploying a relayer. The host needs egress to the public releases list, Aztec node, L1 RPC, selected deployments' HTTPS enclave routes and sanctions list. The relayer's read L1 RPC must support `eth_simulateV1`. Use a reviewed regional x86_64 Amazon Linux 2023 AMI and a reviewed `linux/amd64` ECR image pinned by digest. Keep secret values out of config, tfvars, plans, user data and Terraform state.

Run [Deploy relayer](../../.github/workflows/relayer-deploy.yml). It prepares the public inputs, checks each selected deployment, builds the image, applies foundation, seeds and funds the signer, applies runtime, starts the active relayer, checks its workers and publishes a **verified** receipt with the Portals observed at verification. The deployment build keeps commit provenance in its immutable ECR tag and receipt rather than the image config, so identical runtime bytes reuse a digest. Formal public release builds still bake their semantic version and revision into the image. The start step restarts the service and checks that it is active; the readiness check reads the probe's health and cursor metrics. Per-worker behaviour is not inspected by the deployer: a historical worker that stays down is left to the alarms and to the app entry's funded-deposit smoke. The receipt records the manifest URL, pin and rollup version, policy, image and runtime outputs, and the Portals the policy selected at verification. App-entry composition discovers verified receipts, rereads their releases lists and policies, and runs a funded-deposit smoke only when one serves that Portal. A Portal absent from the verified snapshot gets one five-minute discovery wait before the smoke funds its SIPA.

The first redeploy of a relayer with a legacy verified receipt accepts that receipt as its existing identity anchor, then advances `current.json` to the single-stage verified format. No catalog edit is required.

The [deploy runbook](../root/DEPLOY_RUNBOOK.md) gives the end-to-end sequence, publication paths and verification points. For a local run, build the deployer and use the same stages as the workflow from the repository root:

```sh
export TARGET_ENVIRONMENT=dev RELAYER_ID=rly-example
export AWS_REGION=$(jq -r .region "environments/profiles/$TARGET_ENVIRONMENT.json")
config=/path/to/private-relayer-workdir/relayer-config.json
out=/path/to/private-relayer-workdir
corepack yarn install --immutable
corepack yarn deploy:build
source deployer/bash/shared/load_deploy_env.sh RELEASE_BUCKET RELAYER_STATE_BUCKET RELAYER_PAYOUT_TOKENS RELAYER_EXCLUDE_PORTALS
corepack yarn deploy relayer_prepare "$config" "$out" 1 0xYOUR_PINNED_PORTAL
source deployer/bash/shared/load_deploy_env.sh RELAYER_L1_RPC_URL=L1_RPC_URL RELAYER_AZTEC_NODE_API_KEY=AZTEC_NODE_API_KEY
corepack yarn deploy relayer_check_inputs "$config" "$out"
```

The workflow also handles image publication, Terraform, signer funding, host start and receipt publication. Use its reviewed stages for those changes. `apply_relayer_foundation.sh` and `apply_relayer_runtime.sh` accept `plan` and `apply-plan`; the default `all` plans and applies.

## Host state and operations

The private host has no public IP. Its `/var/lib/oxide-relayer` EBS volume is mounted in the container as `/data`, with one `oxide-relayer-{portal}.sqlite3` file per worker. The volume has `prevent_destroy`. Before replacing the host, stop the old service, detach the volume cleanly and attach it to the replacement in the same AZ; changing AZ requires an explicit data move. Back up the state and rehearse restore before production use. Host root and Docker administrators can access the signer in the root-only runtime environment, so treat the host as a signing machine.

The probe publishes `RelayerHealthy`, `CursorAgeSeconds` and `DiskFreeBytes`; EC2 status checks have separate alarms. Expect health and cursor alarms while the service is disabled. Configure a monitored alarm topic before cutover. Monitor signer balance, discovery lag, pending operations, transaction outcomes and enclave errors. The L2 operation payload is short lived: a newly published Portal should be allowed to reach an active worker before smoke or user operations are broadcast. A non-pinned worker that exhausts bounded startup retries stays down until the process restarts, even though manifest refresh continues.

Current host activation enables both `l1-operations` and `fpc-funding` for every activated ID; `epoch-proofs` is not enabled by this host flow. If multiple IDs pin the same Portal, they can duplicate FPC-funding attempts as well as race on L1 operations. Choose pins and activations with that behavior in mind until modes are configurable per ID.
