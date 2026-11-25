# v5 snapshot service

These two Terraform roots host `yarn-project/snapshot-service` from the `v5-pinned` branch. One host serves one frozen v5 rollup over the Aztec node JSON-RPC protocol. The zk.money wallet reads it as its v5 node URL, with no API key.

- `foundation/` has one state for each account. It holds the archive bucket and its KMS key, the host security group and the log group. It reads the `oxide-snapshot-<env>` ECR repository, which `infra/root` creates with the other service repositories.
- `runtime/` has one state for each rollup. It holds the release parameter, the EC2 host and its EBS volume, the public endpoint (CloudFront, WAF and ALB) and the alarms.

| Account | `environment` | `rollup_version` | `dns_parameter_prefix` | Public URL |
| --- | --- | --- | --- | --- |
| prod | `v6-prod` | `4248422647` (mainnet) | `/oxide/prod/shared/fleet` | `https://v5-snapshot.oxide.zk.money` |
| staging | `v6-staging` | `1821665230` (Sepolia) | `/oxide/staging/shared/fleet` | `https://v5-snapshot.staging.oxide.zk.money` |

The runtime does not deploy to `v6-dev`: that account publishes no zone or wildcard certificate, and its region is `eu-west-2`, while CloudFront takes only `us-east-1` certificates.

On each service start, the host reads its release parameter. If the volume does not hold the release's archive, the host downloads it, checks its SHA-256 and unpacks it. Then it runs `serve` in the release image.

The WAF blocks a body over 64 KiB with a 413, a request that the AWS common rule set matches with a 403, and an IP address that sends more than `waf_ip_rate_limit` (10,000) requests in 5 minutes with a 429. These blocks carry `Access-Control-Allow-Origin: *`, so a browser can read the status. The limit counts OPTIONS preflights separately, and a blocked preflight gets a plain 403. One upgrade of an account with many v5 deposits sends up to about 3,000 requests in 5 minutes.

## Deploy

`snapshot-deploy.yml` builds the image at a `v5-pinned` commit, applies both roots, restarts the service and checks that the public URL returns `pinned_block`. Before the first run in an environment, apply `infra/root` at or after the commit that adds the snapshot ECR repository, because the foundation reads it.

```sh
gh workflow run snapshot-deploy.yml -f environment=<env> -f rollup_version=<rollup_version> \
  -f commit=<40-character v5-pinned commit> -f archive_key=v5/<rollup_version>/<name>.tar.zst \
  -f archive_sha256=<archive SHA-256> -f pinned_block=<pinned block>
```

## Upload an archive

Upload the archive before the first run for a rollup, and before each run with a new archive.

1. Run `verify` on the snapshot directory, with `--scratch-dir` on the same filesystem. Pass an L1 RPC and every frozen source portal of the rollup, as `--l1-rpc <url> --portal <address> --portal <address>`. `verify` checks that the snapshot holds the block at which each portal froze. The pin is at or after the latest freeze, so its archive root is not the portals' frozen archive.
2. Stop every `serve` of the directory. Archive the contents of the directory:

   ```sh
   tar -C <snapshot dir> -cf - . | zstd -T0 -o <name>.tar.zst
   sha256sum <name>.tar.zst > <name>.tar.zst.sha256
   ```

3. Upload both files to the foundation's `archive_bucket` output. In a new account, run the workflow once first. It applies the foundation and stops at the archive check.

   ```sh
   aws s3 cp <name>.tar.zst s3://<archive_bucket>/v5/<rollup_version>/<name>.tar.zst
   aws s3 cp <name>.tar.zst.sha256 s3://<archive_bucket>/v5/<rollup_version>/<name>.tar.zst.sha256
   ```

To serve the bucket to anyone through CloudFront, set the `archive_public_read` default to `true` in `foundation/variables.tf`. The workflow passes only the environment and region, so it resets any value set outside the repository.

## Recovery

The bucket is versioned. Nobody can capture a rollup again after its archive nodes stop, so do not delete an archive that a release names. If the volume is lost, remove its `prevent_destroy` guard, replace the volume and run the workflow.
