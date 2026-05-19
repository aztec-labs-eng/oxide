# static-site

Private S3 bucket + CloudFront distribution with Origin Access Control. SPA-friendly by default (403/404 → `/index.html` with HTTP 200) so client-side routing works under deep-linked URLs.

Used for `apps/registration-ui/` and `apps/predicate-docs/`; designed to also drop in for any future static asset.

## Usage

```hcl
module "registration_ui" {
  source          = "../../modules/static-site"
  env             = "dev"
  purpose         = "registration-ui"
  bucket_name     = "oxide-registration-ui-dev"
  kms_key_arn     = aws_kms_key.dev.arn
  writer_role_arn = module.cd_dev_role.arn

  # Optional custom domain.
  # aliases             = ["register.dev.oxide.example"]
  # acm_certificate_arn = aws_acm_certificate.register_dev.arn
}

output "registration_ui_url" {
  value = module.registration_ui.site_url
}
```

## Architecture parity with env-registry-bucket

This module and [`env-registry-bucket`](../env-registry-bucket/) are structurally identical (private S3 + CloudFront + OAC + KMS-encrypted-writer policy). The differences:

| Aspect                      | `static-site`                                    | `env-registry-bucket`                                                       |
| --------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------- |
| SPA error fallback          | Yes by default (`spa_fallback`)                  | No — serves a single well-known JSON                                        |
| Writer action set           | `PutObject`, `PutObjectAcl`, `DeleteObject`      | `PutObject`, `PutObjectAcl` (no delete — the registry is append-only)       |
| Bucket name constraint      | Convention only                                  | Hard-enforced `oxide-env-registry-*` so the OPA whitelist matches           |
| Default cache TTL strategy  | CloudFront-managed `CachingOptimized`            | Same (CloudFront-managed `CachingOptimized`; cd-dev invalidates on write)   |

Both modules are kept separate because the writer permission set is genuinely different — sharing a wrapper would mean forcing `DeleteObject` on the registry, which contradicts the append-only contract.

## SPA fallback

```
GET /some/deep/route  → S3 returns 404
                     → CloudFront rewrites to 200 + /index.html
                     → Browser's client-side router takes over
```

Pass `spa_fallback = false` for non-SPA content (doc generators with real 404 pages, for example).

## Custom domain

1. ACM cert in **us-east-1** covering the alias.
2. Set `aliases` + `acm_certificate_arn`. The module precondition refuses one without the other.
3. Route53 ALIAS record pointing at `aws_cloudfront_distribution.this.domain_name`.

## Migration / import

```sh
terraform import 'module.registration_ui.aws_cloudfront_distribution.this' E1A2B3C4D5E6F7
terraform import 'module.registration_ui.module.bucket.aws_s3_bucket.this' oxide-registration-ui-dev
```
