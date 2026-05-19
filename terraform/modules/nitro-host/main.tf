terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Single Nitro-Enclaves-capable EC2 instance for the oxide-tee enclave. Ports
# the legacy `enclave/aws/stack.yaml` CloudFormation with three improvements:
#
#   1. Wraps the EC2 IAM role in module.secure-role so the role name is
#      `oxide-<name>-host` (grep-friendly) and the policy validations apply
#      uniformly with every other role this codebase owns.
#   2. EBS encryption is forced on the root volume. Account-default EBS
#      encryption from oxide-account covers everything else; making it
#      explicit here means the module is correct even if the account-default
#      ever gets reverted.
#   3. The security group declares its egress block explicitly instead of
#      relying on the AWS-default "all outbound allowed". The default is
#      preserved (egress to anywhere on any protocol) but visible in code.
#
# What this module does NOT do:
#  - Bootstrap the EIF or the proxy. That's `enclave/aws/deploy.sh` today and
#    becomes SSM Run Command in the cd-dev `register-enclave` step.
#  - Provision a VPC. Uses the default VPC of the region (matches the legacy
#    stack); pass `vpc_id` / `subnet_id` to override.
#  - Manage DNS. Plug the EIP into a Route53 record from the calling module
#    if you want a stable hostname.

# ---------- VPC + AMI lookups ----------

data "aws_vpc" "default" {
  count   = var.vpc_id == "" ? 1 : 0
  default = true
}

data "aws_subnets" "default" {
  count = var.subnet_id == "" ? 1 : 0
  filter {
    name   = "vpc-id"
    values = [local.vpc_id]
  }
  filter {
    name   = "default-for-az"
    values = ["true"]
  }
}

data "aws_ssm_parameter" "al2023_ami" {
  count = var.ami_id == "" ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

locals {
  vpc_id    = var.vpc_id != "" ? var.vpc_id : try(data.aws_vpc.default[0].id, "")
  subnet_id = var.subnet_id != "" ? var.subnet_id : try(tolist(data.aws_subnets.default[0].ids)[0], "")
  ami_id    = var.ami_id != "" ? var.ami_id : try(data.aws_ssm_parameter.al2023_ami[0].value, "")
}

# ---------- IAM role (via secure-role) ----------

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

module "role" {
  source            = "../secure-role"
  name              = "${var.name}-host"
  description       = "EC2 host role for the ${var.name} Nitro enclave. SSM Session Manager fallback + future SSM Run Command for deploys."
  trust_policy_json = data.aws_iam_policy_document.trust.json

  # AmazonSSMManagedInstanceCore: covers Session Manager + Run Command + Patch
  # Manager.
  # AmazonEC2ContainerRegistryReadOnly: the host pulls the freshly-built `oxide-tee`
  # image from ECR during cd-dev's register-enclave step (and during the GK-603
  # dry-run today). Read-only — the host never pushes.
  # No inline policies — keeps secure-role's wildcard / condition validations
  # trivially satisfied.
  managed_policy_arns = [
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
    "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly",
  ]

  tags = var.tags
}

resource "aws_iam_instance_profile" "this" {
  name = "oxide-${var.name}-host"
  role = module.role.name
  tags = var.tags
}

# ---------- Security group ----------

resource "aws_security_group" "this" {
  name        = "oxide-${var.name}-host"
  description = "oxide-${var.name}: SSH + proxy HTTP."
  vpc_id      = local.vpc_id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-host"
  })
}

resource "aws_vpc_security_group_ingress_rule" "ssh" {
  # checkov:skip=CKV_AWS_24:Default allowed_ssh_cidr is 0.0.0.0/0 because SSH is key-only on AL2023; the variable description explicitly says to override to <ip>/32 for prod-like envs. Hardening lives in caller, not here.
  security_group_id = aws_security_group.this.id
  description       = "SSH from operator. Key-only on AL2023; restrict CIDR for prod-like envs."
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
  cidr_ipv4         = var.allowed_ssh_cidr
}

resource "aws_vpc_security_group_ingress_rule" "proxy" {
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

# ---------- EC2 instance ----------

locals {
  user_data = <<-USERDATA
    #!/bin/bash
    set -euxo pipefail

    # Bootstrap-only: nitro-cli, Docker, Node ${var.node_major_version} (for the
    # proxy), socat (host-side VSOCK->TCP bridge). No @aztec deps, no build
    # tooling — operator scripts run on the dev box, not here.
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

    # Paths the deploy script will populate.
    mkdir -p /var/lib/oxide-tee /opt/oxide-tee-proxy
    chown ec2-user:ec2-user /var/lib/oxide-tee /opt/oxide-tee-proxy

    # Bring base services up.
    systemctl enable --now docker
    systemctl enable --now nitro-enclaves-allocator.service
  USERDATA
}

resource "aws_instance" "this" {
  ami                  = local.ami_id
  instance_type        = var.instance_type
  key_name             = var.key_name
  iam_instance_profile = aws_iam_instance_profile.this.name
  subnet_id            = local.subnet_id
  vpc_security_group_ids = [
    aws_security_group.this.id,
  ]

  # CKV_AWS_135: c5/m5 family instance types are EBS-optimized by default,
  # but checkov reads the literal attribute. Set it explicitly so the
  # behaviour is also visible to tflint/checkov/anyone reading the plan.
  ebs_optimized = true
  # CKV_AWS_126: detailed (1-minute) CloudWatch metrics. Marginal cost,
  # but useful for the single dev TEE host where any slowdown matters.
  monitoring = true

  enclave_options {
    enabled = true
  }

  root_block_device {
    volume_size           = var.root_volume_size_gb
    volume_type           = "gp3"
    encrypted             = true
    kms_key_id            = var.root_volume_kms_key_id == "" ? null : var.root_volume_kms_key_id
    delete_on_termination = true
  }

  metadata_options {
    # IMDSv2 required — the v1 fallback path is a well-known SSRF amplifier.
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
    instance_metadata_tags      = "enabled"
  }

  user_data                   = local.user_data
  user_data_replace_on_change = true

  tags = merge(var.tags, {
    Name = "oxide-${var.name}-host"
  })

  lifecycle {
    # Surfaces user-data drift in plan, but doesn't try to "fix" the in-place
    # AMI ID on every plan (Amazon refreshes the SSM parameter ~monthly).
    ignore_changes = [ami]
  }
}

resource "aws_eip" "this" {
  count    = var.allocate_eip ? 1 : 0
  domain   = "vpc"
  instance = aws_instance.this.id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-host"
  })
}
