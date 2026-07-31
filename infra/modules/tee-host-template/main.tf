terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Version-independent substrate for oxide-tee Nitro hosts:
#
#   - the EC2 host IAM role + instance profile (SSM Session Manager / Run Command + ECR read),
#     which the tee-fleet module extends with the fleet's S3 / Cloud Map / lifecycle grants,
#   - the host security group, egress-only: hosts take no public address, and their only two
#     admitted sources (the fleet router and the registrar Lambda) are rules the tee-fleet module
#     owns, since the SG and role flow from here into that module,
#   - a launch template carrying the Nitro-Enclaves boot config. The fleet builds its own
#     per-version launch template (its user-data embeds that version's EIF and handles), so this one
#     serves only as the reference boot config for a hand-launched host.
#
# It runs no instance and provisions no VPC: the region's default VPC unless vpc_id overrides it.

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
  # AmazonSSMManagedInstanceCore: Session Manager + Run Command + Patch Manager.
  # AmazonEC2ContainerRegistryReadOnly: the host pulls the freshly-built oxide-tee
  # image from ECR during the per-version deploy's register-enclave step.
  host_managed_policy_arns = [
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
    "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly",
  ]
}

resource "aws_iam_role" "host" {
  name               = "oxide-${var.name}-host"
  description        = "EC2 host role for oxide-tee Nitro enclaves (${var.name}). SSM Session Manager / Run Command + ECR read for the image pull."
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

# ---------- Security group ----------

resource "aws_security_group" "this" {
  name = "oxide-${var.name}-host"
  # Immutable in AWS: editing this string replaces the group, which cannot happen while any host
  # still holds it.
  description = "oxide-${var.name}: SSH + proxy HTTP."
  vpc_id      = local.vpc_id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-host"
  })
}

# This group belongs to hand-launched and pre-fleet hosts, which are reached directly on their public
# address — hence the CIDR rules below. Fleet hosts use the tee-fleet module's own group instead: no
# public address, ingress only from the router and the registrar.

resource "aws_vpc_security_group_ingress_rule" "ssh" {
  count = var.allowed_ssh_cidr == "" ? 0 : 1

  security_group_id = aws_security_group.this.id
  description       = "SSH from operator. Key-only on AL2023."
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
  cidr_ipv4         = var.allowed_ssh_cidr
}

resource "aws_vpc_security_group_ingress_rule" "proxy" {
  count = var.allowed_http_cidr == "" ? 0 : 1

  security_group_id = aws_security_group.this.id
  description       = "HPKE-sealed RPC from clients to the proxy."
  ip_protocol       = "tcp"
  from_port         = var.proxy_port
  to_port           = var.proxy_port
  cidr_ipv4         = var.allowed_http_cidr
}

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.this.id
  description       = "Default-open egress (yum, NodeSource, ECR, SSM)."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# ---------- Launch template ----------

locals {
  user_data = <<-USERDATA
    #!/bin/bash
    set -euxo pipefail

    # Bootstrap-only: nitro-cli, Docker, Node ${var.node_major_version} (for the
    # proxy), socat (host-side VSOCK->TCP bridge). No @aztec deps, no build
    # tooling — operator scripts run elsewhere, not here.
    dnf -y update
    dnf -y install \
      aws-nitro-enclaves-cli aws-nitro-enclaves-cli-devel \
      docker jq socat

    # Node ${var.node_major_version} from NodeSource for the HTTP->VSOCK proxy.
    curl -fsSL https://rpm.nodesource.com/setup_${var.node_major_version}.x | bash -
    dnf -y install nodejs

    # Allocator: ${var.enclave_cpu_count} vCPU / ${var.enclave_memory_mib} MiB
    # — matches enclave/systemd/oxide-tee-enclave.service. Nitro requires
    # enclave memory >= ~4x the Docker image size during boot (it loads the
    # EIF and unpacks the rootfs into tmpfs); ${var.enclave_memory_mib} MiB
    # leaves room for image growth.
    sed -i 's/^cpu_count:.*/cpu_count: ${var.enclave_cpu_count}/'        /etc/nitro_enclaves/allocator.yaml
    sed -i 's/^memory_mib:.*/memory_mib: ${var.enclave_memory_mib}/'      /etc/nitro_enclaves/allocator.yaml

    # ec2-user needs ne (nitro-cli) and docker groups; takes effect on next login.
    usermod -aG ne     ec2-user
    usermod -aG docker ec2-user

    # Paths the deploy step will populate.
    mkdir -p /var/lib/oxide-tee /opt/oxide-tee-proxy
    chown ec2-user:ec2-user /var/lib/oxide-tee /opt/oxide-tee-proxy

    # Bring base services up.
    systemctl enable --now docker
    systemctl enable --now nitro-enclaves-allocator.service
  USERDATA
}

resource "aws_launch_template" "this" {
  name        = "oxide-${var.name}-host"
  description = "oxide-tee Nitro host. The per-version deploy's RunInstances launches one instance per version from this template."

  image_id      = local.ami_id
  instance_type = var.instance_type
  key_name      = var.key_name

  iam_instance_profile {
    arn = aws_iam_instance_profile.this.arn
  }

  # Nitro Enclaves toggle. The whole point of this substrate.
  enclave_options {
    enabled = true
  }

  # c5/m5/r5 families are EBS-optimized by default; set explicitly so it's
  # visible in the rendered template.
  ebs_optimized = true

  monitoring {
    enabled = true
  }

  network_interfaces {
    # The per-version deploy launches into the default VPC's public subnets;
    # instances need a public IP to be reachable before an EIP is associated.
    associate_public_ip_address = true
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
      "oxide:tier" = "tee-host"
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
    # template version on every plan. Bump deliberately by tainting / changing
    # ami_id when a refresh is wanted.
    ignore_changes = [image_id]
  }
}
