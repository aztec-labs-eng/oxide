# terraform/policies

OPA-Rego policies enforced by `conftest` against the JSON output of `terraform plan` for every PR that touches `terraform/**`. The wrappers under `terraform/modules/secure-*` enforce the same invariants at module instantiation; this bundle is the backstop for any resource that bypasses the wrapper.

## Files

- `s3.rego` — every `aws_s3_bucket` must have versioning, server-side encryption, public-access block, and ownership controls. Public-access toggles must all be `true` unless the bucket name is on the explicit env-registry whitelist.
- `iam.rego` — `Allow` statements may not use wildcard actions (`*` or `service:*`) or wildcard resources (`*`), and must include a `Condition` block. Both rules can be relaxed per statement via `Sid="OxideAllowWildcardAction"` or `Sid="OxideAllowMissingCondition"` — the Sid is the artifact that documents *why* the relaxation is acceptable in code review.

## Running locally

```sh
cd terraform/envs/dev
terraform init -backend=false -input=false
terraform plan -refresh=false -input=false -out=plan.bin
terraform show -json plan.bin > plan.json
conftest test -p ../../policies plan.json
```

## Authoring new policies

- Always import `future.keywords.in` so set construction reads naturally.
- Yield `deny` (or `warn`) as a set of strings; each string is one violation message.
- Test each new rule against a hand-rolled fixture under `terraform/test/fixtures/policies_input/` so we don't ship a rule that's permissive by accident.
