# `deploy-role`

Attaches the resource-specific `artifacts`, `compute`, and optional `fleet`
inline policies to an existing Oxide deploy role.

The split bootstrap deliberately separates identity creation from access:

- `10-core` creates `oxide-deploy`, its GitHub OIDC trust, and its permissions
  boundary before any producer state needs to reference the role.
- `30-access` calls this module after platform, fleet, and resolver resources
  exist, supplying their ARNs and generated identifiers.

This arrangement removes the old role/bucket/secret/fleet dependency cycle
without passing values through Terraform remote state. The boundary remains the
effective ceiling and denies IAM, organization, and account mutation.

Required inputs describe the existing role and resources it may use:
`role_name`, `account_id`, `ssm_path_prefix`, `secrets_name_prefix`, ECR and S3
ARNs, CloudFront distribution ARNs, host roles/launch templates, the app KMS
key, and (when enabled) fleet and resolver roles.
