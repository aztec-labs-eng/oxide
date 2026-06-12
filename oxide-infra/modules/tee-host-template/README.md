# `tee-host-template`

Reusable substrate for the oxide-tee Nitro host. Owns the version-independent
pieces the per-version deploy instantiates, but **runs no instance**:

- EC2 host IAM role (`oxide-<name>-host`) + instance profile —
  `AmazonSSMManagedInstanceCore` + `AmazonEC2ContainerRegistryReadOnly`.
- Security group (`oxide-<name>-host`) — SSH, proxy port, default-open egress.
- Launch template (`oxide-<name>-host`) — Nitro Enclaves enabled, IMDSv2 required,
  encrypted gp3 root, AL2023, base packages (nitro-cli, Docker, Node, socat).

The per-version deploy calls `ec2:RunInstances` against the launch template once
per version, so the deploy role needs only `RunInstances` + a scoped
`iam:PassRole` on the host role — never `iam:CreateRole`. EIPs are allocated and
associated per instance by the per-version deploy (a launch template cannot carry
an EIP).

Launched instances are tagged `oxide:tier = tee-host`; the deploy role's
`ssm:SendCommand` and `ec2:TerminateInstances` grants are scoped by that tag.

## Inputs

`name`, `key_name` (required); `instance_type`, `vpc_id`, `subnet_id`, `ami_id`,
`allowed_ssh_cidr`, `allowed_http_cidr`, `proxy_port`, `enclave_cpu_count`,
`enclave_memory_mib`, `root_volume_size_gb`, `root_volume_kms_key_id`,
`node_major_version`, `tags`.

## Outputs

`launch_template_id` / `_arn` / `_latest_version`, `security_group_id`,
`host_role_name` / `_arn`, `instance_profile_name` / `_arn`.
