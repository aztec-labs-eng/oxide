# secure-role

Thin convention wrapper around `aws_iam_role` that enforces two things at plan time:

1. **No wildcard actions** (`*` or `service:*`) in inline policies.
2. **Every statement has a `Condition` block.**

Both rules can be relaxed per statement via a `Sid` escape hatch (`OxideAllowWildcardAction`, `OxideAllowMissingCondition`). The escape hatches force a code comment that documents *why* the relaxation is acceptable — the goal is friction, not impossibility.

The same rules are re-applied across the entire planned config by the conftest bundle under `terraform/policies/iam.rego`, so a hand-rolled `aws_iam_role_policy` resource that bypasses this wrapper still fails the PR gate.

## Usage

```hcl
data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

module "registration_archiver" {
  source            = "../../modules/secure-role"
  name              = "registration-archiver-dev"
  description       = "Lambda that archives TEE registration records to S3."
  trust_policy_json = data.aws_iam_policy_document.trust.json

  inline_policies = {
    "write-archive" = jsonencode({
      Version = "2012-10-17"
      Statement = [{
        Sid    = "WriteRegistrationsBucket"
        Effect = "Allow"
        Action = ["s3:PutObject"]
        Resource = ["${module.registrations.arn}/*"]
        Condition = {
          StringEquals = { "s3:x-amz-server-side-encryption" = "aws:kms" }
        }
      }]
    })
  }
}
```

## Conventions

- Role name is forced to `oxide-<key>` so `aws iam list-roles --query 'Roles[?starts_with(RoleName, \`oxide-\`)]'` surfaces every role this codebase owns.
- `description` is required so CloudTrail trails are self-documenting.
- `max_session_seconds` defaults to 3600 (1h). Longer sessions are allowed up to 12h with explicit justification in the variable.
- The `Sid` escape hatches are deliberately verbose. If you find yourself reaching for them in more than one or two places, the policy probably wants a different shape.
