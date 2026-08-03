# `tee-host-role`

The EC2 host identity every oxide-tee Nitro host runs under, and nothing else:

- Host IAM role (`oxide-<name>-host`) — `AmazonSSMManagedInstanceCore` +
  `AmazonEC2ContainerRegistryReadOnly`.
- Instance profile (`oxide-<name>-host`).

The role is the extension point: `tee-fleet` attaches the fleet's own inline policy
(EIF read from S3, Cloud Map registration, lifecycle and instance-health calls) to
it, and the fleet's per-version launch template carries the instance profile. The
deploy role therefore needs only a scoped `iam:PassRole` on the role — never
`iam:CreateRole`.

Launch template, security group and boot config live with the fleet, which builds
its own per version.

## Inputs

`name` (required); `tags`.

## Outputs

`host_role_name`, `host_role_arn`, `instance_profile_arn`.
