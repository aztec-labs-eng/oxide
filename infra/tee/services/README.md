# Fleet services stack

This stack deploys the private registrar and router ECS services, public HTTPS ALB, lifecycle event queue, DynamoDB claim/job stores, registrar secret path, IAM, and alarms. Apply the `../platform` changes first; this stack reads its remote state.

Create a reviewed variable file outside the repository's ignored `*.tfvars` pattern. Required values are `fleet_id`, `platform_state_bucket`, `router_image`, `registrar_image`, `router_version`, `registrar_version`, `domain_name`, `public_zone_id`, `alarm_topic_arn`, and `releases`. Images must use `@sha256:` digests; the [integrated TEE release workflow](../../../docs/tee-release-build.md) publishes and records those exact registrar and router references. Set `domain_name` to one label under `oxide.dev.zk.money`, such as `flt-dev-cust-003.oxide.dev.zk.money`. The HTTPS listener reads root's shared eu-west-2 certificate ARN from `/oxide/dev/shared/tee/ingress-certificate-arn` in SSM. Each release has this shape:

```hcl
releases = [{
  id       = "reviewed-release-id"
  asg_name = "oxide-tee-<fleet_id>-reviewed-release-id"
  manifest = {
    bucket = "reviewed-artifact-bucket", key = "artifacts/enclave/.../release.json"
    version_id = "reviewed-s3-version", sha256 = "reviewed-64-character-sha256"
  }
  portal_deployment_block = "reviewed-L1-block-number"
  portal_code_hash        = "0x...reviewed-64-hex-character-code-hash"
  l2_artifact = {
    bucket = "reviewed-artifact-bucket", key = "reviewed/OxideToken.json"
    version_id = "reviewed-s3-version", sha256 = "reviewed-64-character-sha256"
  }
}]
```

Initialize with `terraform init -reconfigure -backend-config=../backend.hcl -backend-config="key=tee/dev/<fleet_id>/services/terraform.tfstate"`, then plan with the reviewed variable file. Use the same `fleet_id` for the platform and releases roots. Use a separate Terraform data directory for each ID when fleets may run concurrently. Review the final IAM, chain RPC CIDRs in the platform stack, release pins, domain/certificate, and image digests before applying. The default `registrar_desired_count = 0` creates the encrypted secret path without starting a task. Export `terraform output -json` from this root to a private file, set `TEE_REGISTRAR_FUNDED_KEYS_FILE` to a file containing the JSON fields listed in [`../env.json`](../env.json), then run `bash tools/deploy/bash/shared/seed_env_secrets.sh infra/tee/env.json SERVICES_OUTPUT_JSON --require TEE_REGISTRAR_FUNDED_KEYS` from the repository root. Set `registrar_desired_count = 1` in the reviewed variable file and apply the next plan. No funded key belongs in Terraform state or a container image.

The service configuration uses a single registrar task and a stop-before-start deployment to serialize use of its funded accounts. The per-instance claim still fences crash recovery. Scale-out of registrar tasks requires a separately reviewed account nonce and transaction-journal design.
