# v5 snapshot service

These two Terraform roots host `yarn-project/snapshot-service` from the `v5-pinned` branch. One host serves one frozen v5 rollup over the Aztec node JSON-RPC protocol. The zk.money wallet reads it as its v5 node URL, with no API key.

- `foundation/` has one state for each account. It holds the `oxide-snapshot-<env>` ECR repository, the archive bucket and its KMS key, the host security group and the log group. It uses the shared network that `infra/root` publishes for the environment.
- `runtime/` has one state for each rollup. It holds the release parameter, the EC2 host and its EBS volume, the public endpoint and the alarms.

| Account | `environment` | `rollup_version` | `dns_parameter_prefix` | Public URL |
| --- | --- | --- | --- | --- |
| prod | `v6-prod` | `4248422647` (mainnet) | `/oxide/prod/shared/fleet` | `https://v5-snapshot.oxide.zk.money` |
| staging | `v6-staging` | `1821665230` (Sepolia) | `/oxide/staging/shared/fleet` | `https://v5-snapshot.staging.oxide.zk.money` |
| dev | `v6-dev` | `1821665230` (Sepolia) | none | none |

The runtime does not deploy to `v6-dev`. That account publishes no zone or wildcard certificate under a `dns_parameter_prefix`, and its region is `eu-west-2`, while CloudFront takes only `us-east-1` certificates.

## Request path

A request goes to CloudFront, which terminates TLS with the account's `*.<domain>` certificate. The WAF on the distribution blocks a body larger than `max_body_bytes` (default 64 KiB) and an IP address that sends more than `waf_ip_rate_limit` requests in 5 minutes (default 1500). CloudFront then sends the request over HTTPS to an ALB at `<host_label>-origin.<domain>`. The ALB accepts only CloudFront's origin-facing addresses. It forwards a request to port 8080 on the host only when the request carries the distribution's secret `X-Oxide-Origin` header, and answers 403 to all other requests. The service answers CORS for every origin. Unlike `infra/resolver`, the runtime owns this edge, because each rollup has its own hostname, and an ALB listener rule checks the header, because the origin is an EC2 host.

## Host

On each start of `oxide-snapshot.service`, the host reads the release parameter `/oxide-snapshot-<env>-<rollup>/release`. If the volume does not hold the release's archive, the host downloads the archive from the bucket, checks its SHA-256, and unpacks it into `/var/lib/oxide-snapshot/data`. A failed check stops the start. Then the host runs `serve` in the release image.

The archive holds the whole snapshot directory after `verify`, `world_state/` included, so the first `serve` listens within minutes. For mainnet the directory is 4.6 GB. `serve` also accepts an archive without `world_state/`: it then builds the trees before it listens, which took 2 hours 6 minutes on mainnet.

## Deployment

`.github/workflows/snapshot-deploy.yml` deploys one rollup. Its inputs are the GitHub environment, `rollup_version`, a `v5-pinned` commit, `archive_key`, `archive_sha256` and `pinned_block`.

1. The `image` job checks that the commit is on `v5-pinned`, then builds `yarn-project/snapshot-service/Dockerfile` at that commit. The job has no permission to request AWS credentials.
2. The `deploy` job runs the scripts in `deployer/bash/snapshot` at the workflow's own commit. It writes the deployment config from the environment profile and the inputs.
3. It applies the foundation, then pushes the image to `oxide-snapshot-<env>` as `v5-<commit>-<run>-<attempt>`.
4. It checks that the bucket holds the archive and a `.sha256` object that records `archive_sha256`. Then it applies the runtime with the pushed image digest.
5. It restarts the service, because the host reads its release only on start. A new `archive_sha256` deletes `/var/lib/oxide-snapshot/data`, including `world_state/`, and restores the new archive.
6. It waits until the host serves the release. Through the public URL, `aztec_getNodeInfo` must report the rollup and the L1 chain, and `aztec_getBlockNumber` must return `pinned_block`. The `ServiceHealthy` and `EndpointHealthy` metrics must then report 1. The job waits about an hour for the host, so an archive without `world_state/` fails it on mainnet.

Both states are in the profile's `rootStateBucket`, under `oxide/<env>/snapshot/foundation/` and `oxide/<env>/snapshot/<rollup_version>/runtime/`. A `namespace` guard in each root refuses to replace the state's environment or rollup. The alarms go to the environment's `ALERTS_TOPIC_ARN`.

```sh
gh workflow run snapshot-deploy.yml -f environment=<env> -f rollup_version=<rollup_version> \
  -f commit=<40-character v5-pinned commit> -f archive_key=v5/<rollup_version>/<name>.tar.zst \
  -f archive_sha256=<archive SHA-256> -f pinned_block=<pinned block>
```

## Upload an archive

The workflow cannot capture or verify a snapshot. Upload the archive before the first run for a rollup, and before each run with a new archive.

1. Run `verify` on the snapshot directory, with `--scratch-dir` on the same filesystem. `verify` checks the snapshot and installs the trees it built as `world_state/`. Compare the pinned archive root that it logs with the portal's frozen archive on L1. The wallet's v5 snapshot runbook gives the commands.
2. Stop every `serve` of the directory. Archive the contents of the directory, not the directory itself:

   ```sh
   tar -C <snapshot dir> -cf - . | zstd -T0 -o <name>.tar.zst
   sha256sum <name>.tar.zst > <name>.tar.zst.sha256
   ```

3. Upload both files to the foundation's `archive_bucket` output. Before the first run in an account, the foundation does not exist yet. Apply it with a first workflow run, which fails at the archive check, or with `terraform apply` in `foundation/`.

   ```sh
   aws s3 cp <name>.tar.zst s3://<archive_bucket>/v5/<rollup_version>/<name>.tar.zst
   aws s3 cp <name>.tar.zst.sha256 s3://<archive_bucket>/v5/<rollup_version>/<name>.tar.zst.sha256
   ```

`serve` checks a shipped `world_state/` only against one leaf of the archive tree. An operator who distrusts a downloaded archive deletes `world_state/` from the unpacked directory and runs `verify` on it.

## Public archive download

`archive_public_read` in the foundation defaults to `false`. When it is `true`, a CloudFront distribution serves the bucket to anyone at the `archive_public_url` output. The bucket itself stays private. The workflow leaves it `false`.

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

## Recovery

The bucket is versioned and keeps every archive. A rollup cannot be captured again after its archival nodes stop, so do not delete an archive that a release names. If the volume is lost, remove its `prevent_destroy` guard, replace the volume, and run the workflow. The new volume restores the archive on its first start.
