# Relayer AWS infrastructure

`foundation` reads the environment's [shared network](../root/NETWORK.md) from SSM and the environment's `oxide-relayer-<environment>` ECR repository, then creates a no-ingress host security group, a CloudWatch log group, and four Secrets Manager containers. The repository is owned by the environment root and shared by every relayer ID in that environment. `runtime` reads only **relayer foundation** state. It creates one private EC2 host, a protected encrypted EBS state volume, a release parameter, IAM, and health alarms. Neither root reads resolver Terraform state. The network is shared, while state and unit resources stay separate.

Apply the environment root before applying this foundation. For an existing unit, the foundation apply forgets its old `oxide-relayer-<environment>-<relayer_id>` repository without deleting it. Publish the image to the shared repository and apply runtime before retiring the old repository. Check every unit's current image URI before removing any legacy repository; old repositories remain in AWS until that cleanup.

The TEE endpoint for this deployment will be public. The host reaches public
HTTPS services such as L1 RPC, the Aztec node, and the sanctions list through
the shared NAT. AWS services use the shared VPC endpoints where configured.
The fleet receipt's `router_url` must resolve to the public HTTPS endpoint and
be reachable from the host before the relayer starts. Port 443 is allowed by
default; add reviewed ports to `egress_tcp_ports` if another endpoint needs
one. One NAT serves both service AZs and all units in this account/Region, so
it is a shared egress failure point.

## State and inputs

Use a versioned, encrypted, access-restricted S3 state bucket. The relayer
uses three catalog references: a bridge receipt, a channel receipt on the same
chain, and a fleet receipt for that bridge. Each is a `{path, sha256}` object.
`relayer_prepare` checks them and writes a generated config file. The Portal
address comes from the bridge receipt.

The workflow input selects `TARGET_ENVIRONMENT` and `RELAYER_ID`. The Region
comes from `environments/profiles/<environment>.json`. Root Terraform
publishes the release bucket, relayer state bucket, KMS key ARN, and alarm topic
ARN to SSM. Optional API-key mode, dev unprofitable-operation mode, and
manifest URL settings are read from SSM.
The reviewed eu-west-2 host AMI ID is pinned in `runtime/host.tf`.
The manifest URL only adds older
deployments for the relayer to watch; `relayer_check_inputs` checks that it
serves a schema v4 document. Terraform defaults cover the remaining sizing
and alarm settings.

The deploy commands derive separate backend keys from the environment and
relayer ID: `relayer/<environment>/<relayer_id>/{foundation,runtime}/terraform.tfstate`.
They pass the matching foundation key to runtime's remote-state reader. AWS
resource names, tags, and log groups include the relayer ID. Both Terraform
roots bind their state to the environment and relayer ID. Changing a binding is
rejected. The Portal is not bound: the relayer keeps its SQLite state per Portal
(`/data/oxide-relayer-{portal}.sqlite3`), so a relayer moves to a new bridge on
the same channel as a new revision. A new channel needs a new relayer ID, because
the relayer's L2 cursor follows one Broadcaster. This is a provisional deployment
namespace, not the receipt format.

Keep secret **values** out of config, tfvars, plans, user data, and Terraform state. The release SSM parameter is a plain String containing the image digest, catalog bucket, receipt references, Portal address, and switches. Foundation creates the relayer signer container from [`env.json`](env.json) and references the shared L1 RPC and Aztec API-key secrets. The host reads `AZTEC_NODE_URL` directly from the shared SSM String at startup. Seed this unit's signer after foundation apply with `corepack yarn deploy seed_aws_params "$TARGET_ENVIRONMENT" --unit <relayer-id> --kind relayer --secrets-only`.

The `ami_id` is a reviewed **regional x86_64 Amazon Linux 2023** image. Pinning it avoids replacing the singleton host when AWS updates the public latest-AMI parameter. The image must likewise be a reviewed **linux/amd64** ECR image manifest pinned by `sha256:` digest, not a mutable tag. The relayer's read L1 RPC must support `eth_simulateV1` for L1 operations, and the signing account needs funds and any required roles. Review L1 chain ID, deployed code, Portal, TEE reachability, SDN list fetch, and Aztec node reachability before enabling submission.

## Local deployment stages

The commands in [`deployer`](../../deployer/) run every stage outside GitHub Actions. TypeScript handles input validation, AWS reads, image publication, and readiness checks. Bash handles Terraform, Docker builds, and secret writes. Install and build the deploy tool once, then run from the repository root with AWS credentials for the chosen account and region. Write the three receipt references to files, export the site settings above, and set `RELAYER_L1_RPC_URL` for `relayer_check_inputs`:

```sh
config=/path/to/private-relayer-workdir/relayer-config.json
out=/path/to/private-relayer-workdir
YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deployer
corepack yarn deploy:build
corepack yarn deploy relayer_prepare "$config" "$out" bridge-ref.json channel-ref.json fleet-ref.json
export UNIT_ID=$(jq -r .relayer_id "$config")
source deployer/bash/shared/load_deploy_env.sh RELAYER_L1_RPC_URL
corepack yarn deploy relayer_check_inputs "$config" "$out"
bash deployer/bash/relayer/build_relayer_image.sh "$out"
bash deployer/bash/relayer/apply_relayer_foundation.sh "$config" "$out"
corepack yarn deploy seed_aws_params "$TARGET_ENVIRONMENT" \
  --unit "$(jq -r .relayer_id "$config")" --kind relayer --secrets-only
corepack yarn deploy relayer_check_secrets "$config" "$out"
corepack yarn deploy relayer_publish_image "$out"
bash deployer/bash/relayer/apply_relayer_runtime.sh "$config" "$out"
corepack yarn deploy relayer_start "$config" "$out"
corepack yarn deploy relayer_publish_deployed "$config" "$out" > "$out/deployed-ref.json"
```

`relayer_publish_deployed` runs the discovery check, then publishes the **deployed** receipt at `oxide-poc/<environment>/deployments/relayer/<relayer_id>/<sha256>.json` and moves that relayer's `current.json` to it. The receipt holds the three receipt references, the image digest, and both Terraform output sets. The command writes the receipt to `$out/relayer-output.json` and prints its reference.

`apply_relayer_foundation.sh` and `apply_relayer_runtime.sh` each accept `plan` to save a plan without applying and `apply-plan` to apply that saved plan. The default `all` plans and applies. The output directory holds temporary plans and JSON stage outputs; it is not a durable receipt store. Runtime reads the actual foundation output and published image digest. A normal redeploy preserves the current submission switch. The [deploy workflow](../../.github/workflows/relayer-deploy.yml) calls these same scripts with one command per step; its dispatch takes the environment, relayer ID, and the three receipt references. It assumes the shared `AWS_DEPLOYMENT_ROLE_ARN` deployment role in the region that `environments/profiles/<environment>.json` lists for the environment. No AWS apply is part of this workspace change.

The image publisher requires a clean committed source tree and verifies the local image ID against the immutable ECR tag and manifest digest. The preflight requires the three receipts to name one target, bridge, host, and fleet. It then checks the L1 chain ID and code at the Portal, OperationExecutor, plain withdrawal executor, and FPC funder, and the subsidy bindings. This deployment flow does not deploy contracts.

## Secrets and release gate

The release parameter also carries `payout_token`, the bridge's environment token from its seed (the Portal's underlying for a plain bridge, the pinned DAI for a Sky bridge). The host writes it as `OXIDE_RELAYER_L1_OPERATIONS_PAYOUT_TOKENS`, so the relayer accepts and is paid in that token rather than defaulting to the Portal's underlying.

Foundation creates only the unit's `l1-private-key` container. The L1 RPC and Aztec API key come from environment Secrets Manager values; the public Aztec node URL comes from SSM. The relayer always sends the API key to the node. `relayer_check_secrets` confirms required inputs exist. The `l1-private-key` is fetched only when `submission_enabled=true`; it remains in Secrets Manager and the root-only `/run/oxide-relayer/runtime.env` tmpfs file during a running service. Host root and Docker administrators can access it, so treat the host as a signing machine.

The EC2 instance runs in a private subnet with no public IP. User data installs Docker and Node.js 24, mounts the state volume, and installs a systemd relayer service **disabled by default**. The host runs `oxide-relayer-prepare.mjs` with `/usr/bin/node-24` before starting the Docker container; its separate `oxide-relayer-probe.mjs` runs every minute. The release parameter is read on each service start, so image digest, receipt, and submission setting updates do not replace the host. Before each start the host fetches the three receipts from the catalog, checks each SHA-256, and mounts them read-only at `/receipts`. The relayer reads them through `OXIDE_BRIDGE_RECEIPT`, `OXIDE_CHANNEL_RECEIPT`, and `OXIDE_FLEET_RECEIPT`, plus `OXIDE_DEPLOYMENT_ENV_MANIFEST_URL` when the release sets one. Both relayer receipts record that URL, or null. The host role may read only those three catalog objects. The deploy workflow starts the service through SSM, restarting it if it is already running so a redeploy loads the new release, with `submission_enabled=false` for a new deployment, and checks the mount, running image, cursor, probe, and CloudWatch log stream. The separate [activation workflow](../../.github/workflows/relayer-activate.yml) takes only the environment and relayer ID. It reads the receipt references from the relayer's current deployed receipt, checks the signer secret and discovery, applies `submission_enabled=true`, restarts through SSM, and checks that the service loaded the new setting. It then publishes a **verified** receipt that names the deployed receipt and moves `current.json` to it; the composer and the end-to-end smoke consume that receipt. Its AWS role needs read access to the private catalog records and write access to its relayer receipt prefix. Locally, run `corepack yarn deploy relayer_current_refs "$RELEASE_BUCKET" "$TARGET_ENVIRONMENT" "$RELAYER_ID" "$out"` and `relayer_prepare`, then `bash deployer/bash/relayer/set_relayer_submission.sh "$config" "$out" on`, `corepack yarn deploy relayer_check "$config" "$out" submission`, and `corepack yarn deploy relayer_publish_verified "$config" "$out"`.

An optional `operation_id` on the activation workflow makes the check wait for an `l1_operation_executed` log event for that operation and verify its L1 transaction receipt. Without one, activation proves only that the signing service is running. Start the relayer before broadcasting the check operation: the L2 payload is short lived. The workflow does not generate an operation itself.

The probe publishes `RelayerHealthy`, `CursorAgeSeconds`, and `DiskFreeBytes` every minute, with EC2 status checks separately alarmed. A missing cursor reports one day of age. Alarms treat missing metrics as failures; before the service is enabled, expect the health and cursor alarms to be in ALARM. Set `alarm_topic_arn` to a monitored SNS topic before cutover; without it alarms have no action. Watch pending operations, transaction outcomes, signer balance, and TEE errors in logs or add dedicated metrics as relayer operations mature.

Application OTLP export is a separate telemetry deployment. These workflows do not require an exporter endpoint or use its delivery as a relayer readiness gate. The AWS native log group, probe, and alarms remain in the relayer roots.

The SQLite database lives on the separate gp3 volume at `/var/lib/oxide-relayer`, mounted into the container as `/data`. Terraform protects this volume with `prevent_destroy`. Only one host may run this relayer's state and signing key. Before host replacement, stop the old service and instance, confirm the volume is cleanly detached, then attach it to the replacement host in the **same AZ** and inspect the cursor before starting. Changing `host_az_index` requires an explicit data migration because EBS volumes cannot attach across AZs. If increasing `volume_size_gb`, grow the mounted XFS filesystem after EBS modification completes. Take encrypted EBS snapshots and rehearse restore before production use.
