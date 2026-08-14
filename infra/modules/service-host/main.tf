terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Reusable substrate for the off-chain service host (account-service,
# resolver-service). Plain AL2023, no Nitro — the version-independent pieces the
# per-deployment-env service deploy instantiates:
#
#   - the EC2 host IAM role + instance profile (SSM Session Manager / Run Command
#     + ECR read for the image pull),
#   - the security group (account-service port public via the host's stable EIP,
#     resolver-service port from CloudFront origin ranges only, plus SSH + egress),
#   - a launch template (Docker + Node, IMDSv2, encrypted root volume).
#
# It does NOT run an instance. The per-deployment-env service deploy
# (deploy/deployment-env-services-stage.sh) calls `ec2:RunInstances` against this template,
# so the deploy role needs only `RunInstances` + a scoped `iam:PassRole` on the
# instance profile.

# ---------- VPC + AMI lookups ----------

data "aws_vpc" "default" {
  count   = var.vpc_id == "" ? 1 : 0
  default = true
}

data "aws_ssm_parameter" "al2023_ami" {
  count = var.ami_id == "" ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

locals {
  vpc_id = var.vpc_id != "" ? var.vpc_id : try(data.aws_vpc.default[0].id, "")
  ami_id = var.ami_id != "" ? var.ami_id : try(data.aws_ssm_parameter.al2023_ami[0].value, "")
}

# ---------- IAM role + instance profile ----------

data "aws_iam_policy_document" "trust" {
  statement {
    sid     = "EC2AssumesThisRole"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

locals {
  # AmazonSSMManagedInstanceCore: Session Manager + Run Command (the deploy stages
  # the service over SSM). AmazonEC2ContainerRegistryReadOnly: the host pulls the
  # service image from ECR during staging.
  host_managed_policy_arns = [
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
    "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly",
  ]
}

resource "aws_iam_role" "host" {
  name               = "oxide-${var.name}-host"
  description        = "EC2 host role for oxide off-chain services (${var.name}). SSM Run Command + ECR read for the image pull."
  assume_role_policy = data.aws_iam_policy_document.trust.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "host" {
  for_each   = toset(local.host_managed_policy_arns)
  role       = aws_iam_role.host.name
  policy_arn = each.value
}

resource "aws_iam_instance_profile" "this" {
  name = "oxide-${var.name}-host"
  role = aws_iam_role.host.name
  tags = var.tags
}

# ---------- Container logs ----------
#
# The resolver watcher ships stdout through the awslogs docker log driver in non-blocking mode (see
# deploy/services/aws/host_stage.sh): an unreachable CloudWatch can never stall the watcher, and the
# bounded buffer drops lines instead. One env-stable group; each cutover version writes its own stream.

resource "aws_cloudwatch_log_group" "resolver_watcher" {
  name              = "/oxide/${var.deployment_env_name}/resolver-watcher"
  retention_in_days = 30
  tags              = var.tags
}

data "aws_iam_policy_document" "logs" {
  statement {
    sid = "ShipResolverWatcherContainerLogs"
    # CreateLogGroup covers the awslogs-create-group fallback on an env whose group is not applied yet.
    actions = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [
      aws_cloudwatch_log_group.resolver_watcher.arn,
      "${aws_cloudwatch_log_group.resolver_watcher.arn}:*",
    ]
  }
}

resource "aws_iam_role_policy" "logs" {
  name   = "container-logs"
  role   = aws_iam_role.host.id
  policy = data.aws_iam_policy_document.logs.json
}

# ---------- Security group ----------
#
# account-service is reached directly on its port via the host's stable EIP — a
# testnet-only posture: it verifies nothing and its signatures cost nothing on
# Sepolia. resolver-service sits behind CloudFront (which is pointed at the host's
# public DNS), so its port admits only CloudFront's origin-facing ranges. SSH is
# key-only.

# AWS publishes the CloudFront origin-facing source ranges as a managed prefix
# list; the resolver-port ingress is scoped to it so there is no bypass of the
# CloudFront HTTPS front.
data "aws_ec2_managed_prefix_list" "cloudfront_origin_facing" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_security_group" "this" {
  name        = "oxide-${var.name}-host"
  description = "oxide-${var.name}: account-service public, resolver-service from CloudFront, SSH."
  vpc_id      = local.vpc_id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-host"
  })
}

resource "aws_vpc_security_group_ingress_rule" "ssh" {
  # checkov:skip=CKV_AWS_24:Default allowed_ssh_cidr is 0.0.0.0/0 because SSH is key-only on AL2023; override to <ip>/32 for prod-like deployment envs.
  security_group_id = aws_security_group.this.id
  description       = "SSH from operator. Key-only on AL2023; restrict CIDR for prod-like envs."
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
  cidr_ipv4         = var.allowed_ssh_cidr
}

resource "aws_vpc_security_group_ingress_rule" "account_public" {
  # checkov:skip=CKV_AWS_260:account-service is intentionally public on testnet — it verifies nothing and its signatures (sponsorships/name-claims) cost nothing on Sepolia. Reached via the host's stable EIP. Restrict account_public_cidr for any env with real value.
  security_group_id = aws_security_group.this.id
  description       = "account-service port, public. Testnet-only posture (no real value at stake)."
  ip_protocol       = "tcp"
  from_port         = var.account_service_port
  to_port           = var.account_service_port
  cidr_ipv4         = var.account_public_cidr
}

resource "aws_vpc_security_group_ingress_rule" "resolver_from_cloudfront" {
  security_group_id = aws_security_group.this.id
  description       = "resolver-service port from CloudFront origin ranges only (no direct bypass of the HTTPS front)."
  ip_protocol       = "tcp"
  from_port         = var.resolver_service_port
  to_port           = var.resolver_service_port
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront_origin_facing.id
}

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.this.id
  description       = "Default-open egress (dnf, NodeSource, ECR, SSM, L1 RPC, Aztec node)."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# ---------- Launch template ----------

locals {
  user_data = <<-USERDATA
    #!/bin/bash
    set -euxo pipefail

    # Bootstrap-only: Docker (the deploy pulls the service image), Node
    # ${var.node_major_version} (runs the service), jq + curl for the deploy's
    # SSM staging. No @aztec deps, no build tooling.
    dnf -y update
    dnf -y install docker jq

    curl -fsSL https://rpm.nodesource.com/setup_${var.node_major_version}.x | bash -
    dnf -y install nodejs

    # Durable data dir for service-local state.
    mkdir -p /var/lib/oxide-resolver-service /opt
    chown ec2-user:ec2-user /var/lib/oxide-resolver-service

    usermod -aG docker ec2-user
    systemctl enable --now docker
  USERDATA
}

resource "aws_launch_template" "this" {
  name        = "oxide-${var.name}-host"
  description = "oxide service host (account-service + resolver-service). The per-env service deploy's RunInstances launches one instance from this template."

  update_default_version = true

  image_id      = local.ami_id
  instance_type = var.instance_type
  key_name      = var.key_name

  iam_instance_profile {
    arn = aws_iam_instance_profile.this.arn
  }

  ebs_optimized = true

  monitoring {
    enabled = true
  }

  network_interfaces {
    # Launched into a public subnet so SSM + ECR are reachable and the EIP can attach. The SG
    # gates the service ports (account public, resolver from CloudFront ranges only). Set
    # associate_public_ip_address false + private subnets + NAT for a fully-private posture.
    associate_public_ip_address = var.associate_public_ip
    security_groups             = [aws_security_group.this.id]
    delete_on_termination       = true
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = var.root_volume_size_gb
      volume_type           = "gp3"
      encrypted             = true
      kms_key_id            = var.root_volume_kms_key_id == "" ? null : var.root_volume_kms_key_id
      delete_on_termination = true
    }
  }

  metadata_options {
    # IMDSv2 required — the v1 fallback path is a well-known SSRF amplifier.
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
    instance_metadata_tags      = "enabled"
  }

  user_data = base64encode(local.user_data)

  tag_specifications {
    resource_type = "instance"
    tags = merge(var.tags, {
      Name         = "oxide-${var.name}-host"
      "oxide:tier" = "svc-host"
    })
  }

  tag_specifications {
    resource_type = "volume"
    tags = merge(var.tags, {
      Name = "oxide-${var.name}-host"
    })
  }

  tags = merge(var.tags, {
    Name = "oxide-${var.name}-host"
  })

  lifecycle {
    # Amazon refreshes the AL2023 SSM parameter ~monthly; don't churn a new
    # template version on every plan. Bump deliberately via ami_id when wanted.
    ignore_changes = [image_id]
  }
}
