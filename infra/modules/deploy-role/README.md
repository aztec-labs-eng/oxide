# `deploy-role`

The scoped per-version deploy role. The oxide repo's per-version deploy
workflow assumes `oxide-<name>` (default `oxide-deploy`) via GitHub OIDC to stand
up a `(portal, L2 token, enclave)` tuple. It is **not** PowerUserAccess and
**not** terraform-admin.

The role itself and its OIDC trust are minted by the shared `github-oidc` module;
this module layers on the bespoke permissions boundary + inline policies below and
passes the boundary into that role.

## What it can do

- Read the deployer key + L1 RPC URL from Secrets Manager (`oxide/<deployment-env>/*`).
- Push the two enclave images to ECR (the passed repo ARNs).
- Launch a Nitro host from the shared launch template (`ec2:RunInstances` +
  `iam:PassRole` on the host role, scoped to `ec2.amazonaws.com`) and drive it
  over SSM Run Command (scoped to hosts tagged `oxide:tier = tee-host`).
- Read/write the lane's SSM params (`/oxide/<deployment-env>/*`).
- Sync + invalidate the deployment-env manifest / static-site CloudFront origins.
- Use the app CMK for SSE-KMS / Secrets / ECR.
- Stand up a version's fleet (ASG, ALB, router service, registrar Lambda, Cloud Map service) and its
  alarms, and apply the Terraform roots that own them — which means reading and writing their state
  objects in the backend bucket under its own CMK. Locking is the S3 lock object beside the state, so
  the boundary admits no `dynamodb`.

## What it can never do

A permissions boundary (`oxide-<name>-boundary`) caps the role's effective
permissions to the deploy service set and **denies every IAM write action**
(`CreateRole`, `PutRolePolicy`, `AttachRolePolicy`, `CreateInstanceProfile`,
`CreateOpenIDConnectProvider`, …) plus `organizations:*` / `account:*`. Even an
over-broad future inline policy cannot let a deploy mint or widen a role.

Blast radius is bounded by this permissions boundary, not by per-statement
action/resource constraints: several deploy actions (`ecr:GetAuthorizationToken`,
the EC2/SSM `Describe*` family) require resource `"*"` by AWS design, so the
boundary is the real ceiling.

## Inputs

`account_id`, `oidc_provider_arn`, `subject_patterns`, `ssm_path_prefix`,
`secrets_name_prefix`, `ecr_repository_arns`, `manifest_bucket_arn`,
`static_site_bucket_arns`, `cloudfront_distribution_arns`, `host_role_arn`,
`kms_key_arn` (required); `state_bucket_arn`, `state_kms_key_arn`,
`launch_template_arn`, `name`, `description`, `region`, `max_session_seconds`,
`tags`.

## Outputs

`role_name`, `role_arn`, `boundary_policy_arn`.
