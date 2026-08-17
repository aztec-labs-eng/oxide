# `deploy-role`

Attaches the resource-specific `artifacts`, `compute`, and optional `fleet`
inline policies to the protocol's deploy role.

The role itself and its OIDC trust are minted by the shared `github-oidc` module;
this module layers on the bespoke permissions boundary + role policies below and
passes the boundary into that role. The fleet policy is customer-managed (the
inline documents together would exceed the role's aggregate inline quota); the
rest are inline.

The module is the protocol's, and only the protocol's. The resolver and the
relayer are deployables of their own; each writes its grants inline in its own
tree (`infra/resolver/bootstrap/stacks/30-access`, `infra/relayer/bootstrap`),
because their surfaces are different — one Lambda, one host and two sites on one
side, one host on the other, and no TEE fleet on either.

The split bootstrap deliberately separates identity creation from access:

- `10-core` creates `oxide-deploy`, its GitHub OIDC trust, and its permissions
  boundary before any producer state needs to reference the role.
- `30-access` calls this module after platform and fleet resources exist,
  supplying their ARNs and generated identifiers.

This arrangement removes the old role/bucket/secret/fleet dependency cycle
without passing values through Terraform remote state. The boundary remains the
effective ceiling and denies IAM, organization, and account mutation.

Required inputs describe the existing role and the resources it may use:
`role_name`, `account_id`, `ssm_path_prefixes`, `secret_names`, ECR and S3 ARNs,
CloudFront distribution ARNs, the host role and launch template, the protocol's
CMK, and (when enabled) the fleet roles.

`ssm_path_prefixes` and `secret_names` are lists, and neither is `/oxide/<env>`
or `oxide/<env>`: those cover the resolver's and the relayer's spaces too, so a
single prefix would leave three deploy roles that are nominally separate and
actually identical. `readonly_ssm_parameter_arns` is the other half of that —
the handles this role takes from another layer, granted one by one and read-only.

`state_bucket_arn` plus `state_key_prefix` grant the state objects for
`infra/oxide/version`, which the deploy applies itself. The bucket is shared with the
other two trees and with the hand-applied bootstrap, so the prefix is what keeps
the role off their states. Locking is the S3 lock object beside the state, so
the boundary admits no `dynamodb`.
