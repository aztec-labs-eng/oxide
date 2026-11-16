# v5 snapshot service

These two Terraform roots host `yarn-project/snapshot-service` from the `v5-pinned` branch. One host serves one frozen v5 rollup over the Aztec node JSON-RPC protocol. The zk.money wallet reads it as its v5 node URL, with no API key.

- `foundation/` has one state for each account. It holds the `oxide-snapshot-<env>` ECR repository, the archive bucket and its KMS key, the host security group and the log group. It uses the shared network that `infra/root` publishes for the environment.
- `runtime/` has one state for each rollup. It holds the release parameter, the EC2 host and its EBS volume, the public endpoint and the alarms.

| Account | `environment` | `rollup_version` | `dns_parameter_prefix` | Public URL |
| --- | --- | --- | --- | --- |
| prod | `v6-prod` | `4248422647` (mainnet) | `/oxide/prod/shared/fleet` | `https://v5-snapshot.oxide.zk.money` |
| staging | `v6-staging` | `1821665230` (Sepolia) | `/oxide/staging/shared/fleet` | `https://v5-snapshot.staging.oxide.zk.money` |

## Request path

A request goes to CloudFront, which terminates TLS with the account's `*.<domain>` certificate. The WAF on the distribution blocks a body larger than `max_body_bytes` (default 64 KiB) and an IP address that sends more than `waf_ip_rate_limit` requests in 5 minutes (default 1500). CloudFront then sends the request over HTTPS to an ALB at `<host_label>-origin.<domain>`. The ALB accepts only CloudFront's origin-facing addresses. It forwards a request to port 8080 on the host only when the request carries the distribution's secret `X-Oxide-Origin` header, and answers 403 to all other requests. The service answers CORS for every origin.

## Host

On each start of `oxide-snapshot.service`, the host reads the release parameter `/oxide-snapshot-<env>-<rollup>/release`. If the volume does not hold the release's archive, the host downloads the archive from the bucket, checks its SHA-256, and unpacks it into `/var/lib/oxide-snapshot/data`. A failed check stops the start. Then the host runs `serve` in the release image.

The archive holds the whole snapshot directory after `verify` and one `serve`, `world_state/` included, so the first `serve` listens within minutes. For mainnet the directory is 4.6 GB. `serve` also accepts an archive without `world_state/`: it then builds the trees before it listens, which took 2 hours 6 minutes on mainnet.

## Before the first rollup in an account

1. Apply the foundation. Use a state key such as `snapshot/<env>/foundation/terraform.tfstate`.

   ```sh
   cd infra/snapshot/foundation
   terraform init -backend-config=../backend.hcl -backend-config="key=snapshot/<env>/foundation/terraform.tfstate"
   terraform apply -var-file=<env>.tfvars
   ```

2. Publish the image from a `v5-pinned` commit. The workflow pushes `oxide-snapshot-<env>:v5-<commit>` and writes the image digest in the run summary.

   ```sh
   gh workflow run snapshot-image.yml -f environment=<env> -f commit=<40-character v5-pinned commit>
   ```

## Operator steps for each rollup

1. Upload the verified snapshot with its checksum.
   1. Run `verify` on the snapshot directory. Compare the pinned archive root that it logs with the portal's frozen archive on L1. The wallet's v5 snapshot runbook gives the commands.
   2. Put `world_state/` in the directory. `verify` builds its trees in scratch space and does not keep them. A separate Oxide PR, not yet open, makes `verify` install its trees into the directory. Until that PR merges, run `serve` once in the release image. If another build wrote the trees under a different schema version, the host deletes and rebuilds them. Wait for the log line `Serving snapshot pinned at block`, then stop the container:

      ```sh
      docker run --rm -v <snapshot dir>:/data <ecr repository>@<image_digest> serve
      ```

   3. Stop every `serve` of the directory. Archive the contents of the directory, not the directory itself:

      ```sh
      tar -C <snapshot dir> -cf - . | zstd -T0 -o <name>.tar.zst
      sha256sum <name>.tar.zst > <name>.tar.zst.sha256
      ```

   4. Upload both files to the foundation's `archive_bucket` output:

      ```sh
      aws s3 cp <name>.tar.zst s3://<archive_bucket>/v5/<rollup_version>/<name>.tar.zst
      aws s3 cp <name>.tar.zst.sha256 s3://<archive_bucket>/v5/<rollup_version>/<name>.tar.zst.sha256
      ```

   `serve` checks a shipped `world_state/` only against one leaf of the archive tree. An operator who distrusts a downloaded archive deletes `world_state/` from the unpacked directory and runs `verify` on it.

2. Set the release. In the runtime variables, set `image_digest` from the image workflow, `archive_key`, `archive_sha256`, and `pinned_block`. Copy the other values from `runtime/terraform.tfvars.example` and the table above.
3. Apply the runtime. Use a state key such as `snapshot/<env>/<rollup_version>/runtime/terraform.tfstate`.

   ```sh
   cd infra/snapshot/runtime
   terraform init -backend-config=../backend.hcl -backend-config="key=snapshot/<env>/<rollup_version>/runtime/terraform.tfstate"
   terraform apply -var-file=<env>-<rollup_version>.tfvars
   ```

4. Check the endpoint. Both calls must answer through the public URL, and the block number must equal `pinned_block`. Then check that the six alarms in the `alarm_names` output are `OK`.

   ```sh
   url=$(terraform output -raw public_url)
   curl -fsS "$url" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"aztec_getNodeInfo","params":[]}'
   curl -fsS "$url" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"aztec_getBlockNumber","params":[]}'
   ```

5. Repeat steps 1 to 4 for each rollup.

## Release changes

Terraform writes the release parameter but does not restart the service. After an apply that changes the release, restart the service:

```sh
aws ssm send-command --instance-ids "$(terraform output -raw instance_id)" --document-name AWS-RunShellScript \
  --parameters 'commands=["systemctl restart oxide-snapshot"]'
```

A new `archive_sha256` deletes `/var/lib/oxide-snapshot/data`, including `world_state/`, and restores the new archive.

## Public archive download

`archive_public_read` in the foundation defaults to `false`. When it is `true`, a CloudFront distribution serves the bucket to anyone at the `archive_public_url` output. The bucket itself stays private.

## Alarms

| Alarm | Fires when |
| --- | --- |
| `instance-status` | An EC2 status check fails. |
| `service-unhealthy` | The container is not running, the volume is not mounted, or `/status` on the host does not answer 200. |
| `endpoint-unhealthy` | Through the public URL, `aztec_getNodeInfo` fails, or `aztec_getBlockNumber` fails or does not return `pinned_block`. The host sends these calls every minute through the NAT gateway. |
| `disk-low` | The volume has less than `disk_free_alarm_gb` free. |
| `server-errors` | The service returns more than `target_5xx_alarm_count` 5xx responses in 5 minutes. |
| `public-unreachable` | Route 53 health checkers cannot fetch `/status` through the public URL. |

`service-unhealthy`, `endpoint-unhealthy` and `public-unreachable` fire on a first start only when the archive has no `world_state/`. That serve does not listen until it builds the trees, about 2 hours on mainnet.

Set `alarm_topic_arn` to the environment's alerts topic to send the alarms to on-call.

## Recovery

The bucket is versioned and keeps every archive. A rollup cannot be captured again after its archival nodes stop, so do not delete an archive that a release names. If the volume is lost, remove its `prevent_destroy` guard, replace the volume, and apply. The new volume restores the archive on its first start.
