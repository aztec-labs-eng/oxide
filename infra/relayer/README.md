# Relayer AWS infrastructure

`foundation` creates a **dedicated relayer VPC**, two public and two private service subnets, an internet gateway, one NAT gateway, a no-ingress host security group, ECR, a CloudWatch log group, and four Secrets Manager containers. `runtime` reads only **relayer foundation** state. It creates one private EC2 host, a protected encrypted EBS state volume, a release parameter, IAM, and health alarms. Neither root uses resolver VPC or resolver Terraform state. These roots have not been applied to AWS.

The TEE endpoint for this deployment will be public. The host reaches it and other public HTTPS services through its own NAT gateway: ECR, SSM, Secrets Manager, the manifest, L1 RPC, Aztec node, and the sanctions list. No VPC peering or private route to the TEE is required. Verify that the manifest's `enclaveUrl` resolves to the public HTTPS endpoint and is reachable from the host before starting the relayer. Port 443 is allowed by default; add reviewed ports to `egress_tcp_ports` if another endpoint needs one. One NAT gateway serves both service subnets, so it is a shared egress failure point inside this dedicated VPC.

## State and inputs

Use a versioned, encrypted, access-restricted S3 state bucket. Copy `deployment.example.json` to a local config file and replace the placeholders. The deploy commands derive separate backend keys from `environment` and `relayer_id`: `relayer/<environment>/<relayer_id>/{foundation,runtime}/terraform.tfstate`. They pass the same foundation key into runtime's remote-state reader. AWS resource names, tags, and log groups include the relayer ID. Both Terraform roots bind their state to the environment and relayer ID; runtime also binds that ID to its Portal. Changing a binding is rejected. This is a provisional deployment namespace, not the stack-wide identity or receipt format.

Keep secret **values** out of the config, tfvars, plan files, user data, and Terraform state; the state contains only secret container ARNs. The release SSM parameter is a plain String containing only a digest, credential-free manifest URL, Portal address, and two switches. Do not place a signed or authenticated URL there. `secret_sources` in the config may name existing Secrets Manager ARNs; the AWS deployment role needs read access to those sources. The shared seeder copies their plain string values into this relayer's secret containers. Alternatively supply `RELAYER_L1_RPC_URL`, `RELAYER_AZTEC_NODE_URL`, `RELAYER_AZTEC_NODE_API_KEY`, and `RELAYER_L1_PRIVATE_KEY` through the calling environment, or set each corresponding `_FILE` variable. An explicit environment value or file takes precedence over `secret_sources`.

The `ami_id` is a reviewed **regional x86_64 Amazon Linux 2023** image. Pinning it avoids replacing the singleton host when AWS updates the public latest-AMI parameter. The image must likewise be a reviewed **linux/amd64** ECR image manifest pinned by `sha256:` digest, not a mutable tag. The manifest URL and Portal must refer to the same deployment. The relayer's read L1 RPC must support `eth_simulateV1` for L1 operations, and the signing account needs funds and any required roles. Review L1 chain ID, deployed code, Portal, TEE reachability, SDN list fetch, and Aztec node reachability before enabling submission.

## Local deployment stages

The commands in [`tools/deploy`](../../tools/deploy/) run every stage outside GitHub Actions. TypeScript handles input validation, AWS reads, image publication, and readiness checks. Bash handles Terraform, Docker builds, and secret writes. Install and build the deploy tool once, then run from the repository root with AWS credentials for the chosen account and region. `relayer_check_inputs` requires a read L1 RPC, either from `secret_sources.l1-rpc-url` or `RELAYER_L1_RPC_URL`:

```sh
config=/path/to/relayer-deployment.json
out=/path/to/private-relayer-workdir
YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deploy-tools
corepack yarn deploy:build
corepack yarn deploy relayer_check_inputs "$config" "$out"
bash tools/deploy/bash/relayer/build_relayer_image.sh "$out"
bash tools/deploy/bash/relayer/apply_relayer_foundation.sh "$config" "$out"
bash tools/deploy/bash/shared/seed_env_secrets.sh infra/relayer/env.json "$out/foundation-outputs.json" --sources "$config"
corepack yarn deploy relayer_check_secrets "$config" "$out"
corepack yarn deploy relayer_publish_image "$out"
bash tools/deploy/bash/relayer/apply_relayer_runtime.sh "$config" "$out"
corepack yarn deploy relayer_start "$config" "$out"
corepack yarn deploy relayer_check "$config" "$out" sync
```

`apply_relayer_foundation.sh` and `apply_relayer_runtime.sh` each accept `plan` to save a plan without applying and `apply-plan` to apply that saved plan. The default `all` plans and applies. The output directory holds temporary plans and JSON stage outputs; it is not a durable receipt store. Runtime reads the actual foundation output and published image digest. A normal redeploy preserves the current submission switch. The [deploy workflow](../../.github/workflows/relayer-deploy.yml) calls these same scripts with one command per step; its dispatch accepts public deployment JSON and checks that its `relayer_id` matches the separate concurrency input. Its AWS role and region come from `RELAYER_AWS_ROLE_ARN` and `RELAYER_AWS_REGION` GitHub environment variables. No AWS apply is part of this workspace change.

The image publisher requires a clean committed source tree and verifies the local image ID against the immutable ECR tag and manifest digest. The config's Portal must appear exactly once in the v4 manifest. The preflight checks its required fields, L1 chain ID when published, and code at the Portal and executor addresses. The service's current manifest parser still requires subsidy and FPC fields even when only `l1-operations` runs. This deployment flow uses the current runtime behavior and does not deploy contracts.

## Secrets and release gate

Foundation creates `l1-rpc-url`, `aztec-node-url`, `aztec-node-api-key`, and `l1-private-key` secret containers under `oxide-relayer-<environment>-<relayer_id>/`, using [`env.json`](env.json) for the slot list. The shared seeder copies supplied values outside Terraform; `relayer_check_secrets` confirms required containers have nonempty current versions. Store plain string values, not JSON wrappers. `l1-rpc-url` and `aztec-node-url` are always required. Set `aztec_api_key_enabled=true` only after seeding its container. The `l1-private-key` is fetched only when `submission_enabled=true`; the key remains in Secrets Manager and the root-only `/run/oxide-relayer/runtime.env` tmpfs file during a running service. Host root and Docker administrators can access it, so limit SSM access and treat the host as a signing machine.

The EC2 instance runs in a private subnet with no public IP. User data installs Docker, mounts the state volume, and installs a systemd relayer service **disabled by default**. The release parameter is read on each service start, so image digest and submission setting updates do not replace the host. The deploy workflow starts the service through SSM with `submission_enabled=false` for a new deployment and checks the mount, running image, cursor, probe, and CloudWatch log stream. The separate [activation workflow](../../.github/workflows/relayer-activate.yml) checks the signer secret and discovery, applies `submission_enabled=true`, restarts through SSM, and checks that the service loaded the new setting. Locally, run `bash tools/deploy/bash/relayer/set_relayer_submission.sh "$config" "$out" on` followed by `corepack yarn deploy relayer_check "$config" "$out" submission`.

An optional `operation_id` on the activation workflow makes the check wait for an `l1_operation_executed` log event for that operation and verify its L1 transaction receipt. Without one, activation proves only that the signing service is running. Start the relayer before broadcasting the check operation: the L2 payload is short lived. The workflow does not generate an operation itself.

The probe publishes `RelayerHealthy`, `CursorAgeSeconds`, and `DiskFreeBytes` every minute, with EC2 status checks separately alarmed. A missing cursor reports one day of age. Alarms treat missing metrics as failures; before the service is enabled, expect the health and cursor alarms to be in ALARM. Set `alarm_topic_arn` to a monitored SNS topic before cutover; without it alarms have no action. Watch pending operations, transaction outcomes, signer balance, and TEE errors in logs or add dedicated metrics as relayer operations mature.

Application OTLP export is a separate telemetry deployment. These workflows do not require an exporter endpoint or use its delivery as a relayer readiness gate. The AWS native log group, probe, and alarms remain in the relayer roots.

The SQLite database lives on the separate gp3 volume at `/var/lib/oxide-relayer`, mounted into the container as `/data`. Terraform protects this volume with `prevent_destroy`. Only one host may run this Portal's relayer state and signing key. Before host replacement, stop the old service and instance, confirm the volume is cleanly detached, then attach it to the replacement host in the **same AZ** and inspect the cursor before starting. Changing `host_az_index` requires an explicit data migration because EBS volumes cannot attach across AZs. If increasing `volume_size_gb`, grow the mounted XFS filesystem after EBS modification completes. Take encrypted EBS snapshots and rehearse restore before production use.
