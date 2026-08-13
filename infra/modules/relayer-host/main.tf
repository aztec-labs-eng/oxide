terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Reusable substrate for per-version relayer hosts. Plain AL2023, no Nitro. Each deployed version
# launches its own small instance from this template (`oxide-relayer-<deployment-env>-<version>-host`), so
# relayers for two versions run side by side during a migration; the version teardown terminates it.
#
#   - the EC2 host IAM role + instance profile (SSM Run Command + ECR read for the image pull),
#   - the security group (SSH + egress only — the relayer has no inbound listener),
#   - a launch template (Docker, IMDSv2, encrypted root volume).
#
# It does NOT run an instance. The per-version relayer step (deploy/relayer-stage.sh) calls
# `ec2:RunInstances` against this template, so the deploy role needs only `RunInstances` + a scoped
# `iam:PassRole` on the instance profile.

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
  # AmazonSSMManagedInstanceCore: Run Command (the deploy stages the relayer over SSM).
  # AmazonEC2ContainerRegistryReadOnly: the host pulls the relayer image from ECR.
  host_managed_policy_arns = [
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
    "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly",
  ]
}

resource "aws_iam_role" "host" {
  name               = "oxide-${var.name}-host"
  description        = "EC2 host role for per-version oxide relayers (${var.name}). SSM Run Command + ECR read + container log shipping."
  assume_role_policy = data.aws_iam_policy_document.trust.json
  tags               = var.tags
}

# ---------- Container logs ----------
#
# The relayer container ships stdout through the awslogs docker log driver in non-blocking mode: an
# unreachable CloudWatch can never stall the relayer, and the bounded buffer drops lines instead. One
# env-stable group; each version's relayer writes its own stream (the version name).

resource "aws_cloudwatch_log_group" "relayer" {
  name              = "/oxide/${var.deployment_env_name}/relayer"
  retention_in_days = 30
  tags              = var.tags
}

data "aws_iam_policy_document" "logs" {
  statement {
    sid = "ShipRelayerContainerLogs"
    # CreateLogGroup covers the awslogs-create-group fallback on an env whose group is not applied yet.
    actions   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [aws_cloudwatch_log_group.relayer.arn, "${aws_cloudwatch_log_group.relayer.arn}:*"]
  }
}

resource "aws_iam_role_policy" "logs" {
  name   = "container-logs"
  role   = aws_iam_role.host.id
  policy = data.aws_iam_policy_document.logs.json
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

# ---------- Security group ----------
#
# The relayer is a background worker: egress to L1 RPC / Aztec node / AWS APIs, no inbound port.
# SSH is key-only.

resource "aws_security_group" "this" {
  name        = "oxide-${var.name}-host"
  description = "oxide-${var.name}: relayer host, egress-only plus SSH."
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

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.this.id
  description       = "Default-open egress (dnf, ECR, SSM, L1 RPC, Aztec node)."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# ---------- Launch template ----------

locals {
  user_data = <<-USERDATA
    #!/bin/bash
    set -euxo pipefail

    # Bootstrap-only: Docker (the deploy pulls the relayer image) + jq for the deploy's SSM staging.
    dnf -y update
    dnf -y install docker jq

    # Durable data dir for the relayer's SQLite state.
    mkdir -p /var/lib/oxide-relayer
    chown ec2-user:ec2-user /var/lib/oxide-relayer

    usermod -aG docker ec2-user
    systemctl enable --now docker
  USERDATA
}

resource "aws_launch_template" "this" {
  name        = "oxide-${var.name}-host"
  description = "oxide per-version relayer host. The relayer deploy step's RunInstances launches one instance per version from this template."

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
    # Launched into a public subnet so SSM + ECR are reachable without a NAT gateway. The SG admits
    # nothing but SSH; the relayer only makes outbound calls.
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
      "oxide:tier" = "relayer-host"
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
