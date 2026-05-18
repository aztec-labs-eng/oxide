# secure-bucket

S3 bucket wrapper enforcing the four ancillary controls we require everywhere: versioning enabled, server-side encryption with a customer-managed KMS key, public-access block (all four toggles on), and `BucketOwnerEnforced` ownership. Access logging is opt-in via `log_bucket_name`.

There is no flag for making the bucket public. The one bucket that serves public content (the env registry) sits behind CloudFront with an Origin Access Control identity — the S3 bucket itself stays private and the CloudFront distribution exposes the content.

## Usage

```hcl
module "registrations" {
  source       = "../../modules/secure-bucket"
  name         = "oxide-registrations-dev"
  kms_key_arn  = aws_kms_key.dev.arn
  log_bucket_name = module.access_logs.id
  tags = {
    purpose = "registration archive"
  }
}
```

## Safety rails

- `kms_key_arn` is required. We don't fall back to AES256-SSE; using a customer-managed KMS key means every read/write is auditable in CloudTrail and we control rotation cadence.
- `block_public_*` are all `true` and not parameterized. A consumer that needs public content must front the bucket with CloudFront + OAC.
- `BucketOwnerEnforced` disables ACLs entirely — uploads from other accounts must use a bucket policy, not an ACL.
- `prevent_destroy` is `false` at the wrapper layer because most buckets are environment-scoped and need to be tearable. Override in the consumer module for stateful buckets (state backend, audit-log archive).

## OPA-Conftest interaction

The conftest bundle under `terraform/policies/s3.rego` enforces the same invariants at PR-plan time. The wrapper is the easy on-ramp; the policy is the backstop for hand-rolled `aws_s3_bucket` resources elsewhere in the codebase.
