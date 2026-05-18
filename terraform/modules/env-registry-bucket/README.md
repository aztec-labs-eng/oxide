# env-registry-bucket

Private S3 bucket fronted by a CloudFront distribution with Origin Access Control. Hosts the env registry JSON (`dev.json`, `staging.json`, `prod.json`) that the cd-dev `update-env-registry` job appends to on every deploy, and that consumer applications (registration UI, predicate docs, scripts) fetch at runtime to discover the current portal / EIF / PCR0 tuple.

## Architecture

```
cd-dev role ──[ s3:PutObject ]──▶ S3 (PRIVATE) ──[ s3:GetObject via OAC ]──▶ CloudFront ──▶ public reads
```

- The S3 bucket stays private. None of the four `block_public_*` toggles is disabled. The OPA `s3.rego` whitelist (`oxide-env-registry-*`) exists as a future escape hatch — currently unused.
- CloudFront reads the bucket via the OAC's sigv4 signing. The bucket policy allows `s3:GetObject` *only* when the request comes via this specific CloudFront distribution (`aws:SourceArn` condition).
- The writer role (cd-dev) gets `s3:PutObject` + `s3:ListBucket`. Writes are forced KMS-encrypted by the `s3:x-amz-server-side-encryption` condition.

## Usage

```hcl
module "env_registry" {
  source          = "../../modules/env-registry-bucket"
  env             = "dev"
  bucket_name     = "oxide-env-registry-dev"
  kms_key_arn     = aws_kms_key.dev.arn
  writer_role_arn = module.cd_dev_role.arn

  # Optional: attach a custom domain (requires ACM cert in us-east-1).
  # aliases             = ["registry.dev.oxide.example"]
  # acm_certificate_arn = aws_acm_certificate.registry_dev.arn
}

output "dev_json_url" {
  value = module.env_registry.dev_json_url
}
```

## Operator workflow

```sh
# After cd-dev's update-env-registry job appends to dev.json:
aws s3 cp /tmp/dev.json "s3://oxide-env-registry-dev/dev.json" \
  --sse aws:kms --sse-kms-key-id "${KMS_KEY_ID}" --profile oxide

aws cloudfront create-invalidation \
  --distribution-id "$(terraform output -raw cloudfront_distribution_id)" \
  --paths '/dev.json' --profile oxide
```

The invalidation is sub-cent and takes a few seconds. CloudFront's default cache TTL is high, so the explicit invalidation is what makes the new `dev.json` visible immediately.

## Custom domain

To serve `dev.json` from `registry.dev.oxide.example`:

1. Request an ACM cert in **us-east-1** (CloudFront only consumes certs from that region) covering `registry.dev.oxide.example`.
2. Set `aliases = ["registry.dev.oxide.example"]` and `acm_certificate_arn = <new-cert-arn>`.
3. Create a Route53 ALIAS record pointing at `aws_cloudfront_distribution.this.domain_name`.

The module's precondition refuses `aliases` without `acm_certificate_arn` so you can't accidentally apply a partial config.

## Why not S3 website hosting

S3 static-website hosting is HTTP-only, lacks IPv6, drops the OAC pattern, and surfaces direct-S3 URLs that bypass CloudFront-level monitoring + WAF. CloudFront-with-OAC adds about 30 lines of HCL and removes those problems wholesale.
