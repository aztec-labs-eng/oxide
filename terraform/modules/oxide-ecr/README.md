# oxide-ecr

ECR repository wrapper with non-negotiable defaults: immutable tags, KMS encryption, scan on push, and a lifecycle policy that prunes untagged images while retaining every tagged image forever.

## Usage

```hcl
module "ecr" {
  source = "../../modules/oxide-ecr"
  repositories = {
    "oxide-tee" = {
      description = "Nitro EIF wrapper image; PCR0 appears in the tag suffix."
    }
    "oxide-tee-proxy" = {
      description = "HTTP-to-VSOCK proxy bundle image."
    }
    "oxide-scripts" = {
      description = "Operator scripts image; cd-dev consumes the pinned tag for each deploy."
    }
  }
  tags = {
    "oxide:env" = "dev"
  }
}

# Reference the URL in a docker push or in the cd-dev push-images job.
output "oxide_tee_repo_url" {
  value = module.ecr.repository_urls["oxide-tee"]
}
```

## Why these defaults

- **Immutable tags** — a `dev-2026.05.18` tag always points at the exact same image SHA. A rebuild for the same date produces `dev-2026.05.18-2`, never silently overwrites. This is the contract `cd-dev.yml`'s `update-env-registry` job depends on.
- **KMS encryption** — required by the OPA `s3.rego` neighbour rule for parity; here it costs nothing and gives CloudTrail-auditable key access.
- **Scan on push** — Inspector findings show up automatically; no extra job in CI.
- **Lifecycle policy** — every tagged image is retained forever (a `dev-*` tag should always be re-deployable), untagged intermediates are pruned after 14 days. Adjust `untagged_retention_days` if you have a heavier intermediate-image workflow.

## Knobs

| Variable                  | When to change it                                                 |
| ------------------------- | ----------------------------------------------------------------- |
| `kms_key_arn`             | Set a CMK for per-tenant isolation; default is `alias/aws/ecr`.   |
| `untagged_retention_days` | Bump if you genuinely want longer untagged history; default is 14.|
| `force_delete`            | Only set `true` for ephemeral test envs you actively re-create.   |

## Migrating an existing repo

`aws_ecr_repository` is `terraform import`-friendly:

```sh
terraform import 'module.ecr.aws_ecr_repository.this["oxide-tee"]' oxide-tee
```

The lifecycle policy is owned by the module after import — the first apply will overwrite any policy that was set by hand.
