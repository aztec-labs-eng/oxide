terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.5"
    }
  }
}

# The resolver's shared SQL store: a single-AZ Postgres instance in private subnets, fronted by RDS Proxy so a
# scaling gateway fleet multiplexes onto a handful of backend connections instead of opening one per instance.
#
# Reachable only from the gateway's Lambda security group and the peered CIDR carrying the EC2 watcher.
#
# The master credential is static: `random_password` into a module-owned secret, no rotation schedule, so the URL
# composed from it stays valid indefinitely. See README for what that trades away and what the real controls are.

# ---------- Credential ----------

resource "random_password" "master" {
  length = 40
  # RDS rejects / @ " and space in master passwords; the URL-composing caller also needs it URL-safe.
  special          = true
  override_special = "-_~."
}

# `aws_db_proxy.auth` reads the credential as a {username, password} JSON secret, so the secret owns both halves.
resource "aws_secretsmanager_secret" "master" {
  # checkov:skip=CKV2_AWS_57:No rotation by design — rotating would invalidate the composed connection URL the gateway and watcher read. README documents the manual change procedure.
  name        = var.credential_secret_name
  description = "resolver store master credential ({username, password} JSON). Consumed by RDS Proxy and by the composed connection URL. No rotation schedule — see modules/resolver-db/README.md."
  kms_key_id  = var.kms_key_arn

  recovery_window_in_days = var.ephemeral ? 0 : 7
  tags                    = var.tags
}

# Write-only so plan/refresh never calls GetSecretValue (the plan-only CI role is denied it); the
# wo_version fingerprint rewrites the version whenever the value changes.
locals {
  master_secret = jsonencode({
    username = var.master_username
    password = random_password.master.result
  })
}

resource "aws_secretsmanager_secret_version" "master" {
  secret_id                = aws_secretsmanager_secret.master.id
  secret_string_wo         = local.master_secret
  secret_string_wo_version = parseint(substr(sha256(local.master_secret), 0, 8), 16)
}

# ---------- Networking ----------

resource "aws_db_subnet_group" "this" {
  name        = "oxide-${var.name}"
  description = "oxide-${var.name}: private subnets for the resolver store."
  subnet_ids  = var.private_subnet_ids
  tags        = var.tags
}

resource "aws_security_group" "db" {
  name        = "oxide-${var.name}-db"
  description = "oxide-${var.name}: Postgres, reachable from the RDS Proxy only."
  vpc_id      = var.vpc_id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-db"
  })
}

resource "aws_security_group" "proxy" {
  name        = "oxide-${var.name}-proxy"
  description = "oxide-${var.name}: RDS Proxy, reachable from the gateway fleet and the peered watcher host."
  vpc_id      = var.vpc_id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-proxy"
  })
}

# Only the proxy talks to the instance; every client goes through the proxy.
resource "aws_vpc_security_group_ingress_rule" "db_from_proxy" {
  security_group_id            = aws_security_group.db.id
  description                  = "Postgres from the RDS Proxy."
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.proxy.id
}

resource "aws_vpc_security_group_egress_rule" "db_all" {
  security_group_id = aws_security_group.db.id
  description       = "Managed-service egress (backups, telemetry)."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "proxy_from_lambda" {
  security_group_id            = aws_security_group.proxy.id
  description                  = "Postgres from the resolver gateway fleet."
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = var.gateway_security_group_id
}

# The watcher host lives in the peered default VPC, so it is admitted by CIDR rather than by SG reference
# (cross-VPC SG references need a shared-VPC/ENI relationship that peering alone doesn't give).
resource "aws_vpc_security_group_ingress_rule" "proxy_from_peer" {
  security_group_id = aws_security_group.proxy.id
  description       = "Postgres from the peered VPC carrying the singleton watcher host."
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
  cidr_ipv4         = var.peer_cidr_block
}

resource "aws_vpc_security_group_egress_rule" "proxy_to_db" {
  security_group_id            = aws_security_group.proxy.id
  description                  = "Postgres to the resolver store."
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.db.id
}

# ---------- Instance ----------

resource "aws_db_instance" "this" {
  # checkov:skip=CKV_AWS_157:Single-AZ by design — the store holds ≤1 day of re-derivable resolution state and a failover replica doubles the fixed monthly cost.
  # checkov:skip=CKV_AWS_293:Deletion protection is enabled for durable environments; only explicit ephemeral environments disable it.
  # checkov:skip=CKV_AWS_353:Performance Insights adds cost for a t4g.micro whose query set is four statements; CloudWatch metrics suffice.
  # checkov:skip=CKV_AWS_354:Performance Insights is off, so its KMS key is moot.
  identifier     = "oxide-${var.name}"
  engine         = "postgres"
  engine_version = var.engine_version
  instance_class = var.instance_class

  allocated_storage     = var.allocated_storage_gb
  max_allocated_storage = 0 # No storage autoscaling: the retention window bounds size at a few hundred MB.
  storage_type          = "gp3"
  storage_encrypted     = true
  kms_key_id            = var.kms_key_arn

  db_name  = var.database_name
  username = var.master_username
  password = random_password.master.result

  db_subnet_group_name   = aws_db_subnet_group.this.name
  vpc_security_group_ids = [aws_security_group.db.id]
  publicly_accessible    = false
  multi_az               = false

  backup_retention_period   = var.backup_retention_days
  copy_tags_to_snapshot     = true
  deletion_protection       = !var.ephemeral
  skip_final_snapshot       = var.ephemeral
  final_snapshot_identifier = var.ephemeral ? null : "oxide-${var.name}-final"

  auto_minor_version_upgrade      = true
  performance_insights_enabled    = false
  enabled_cloudwatch_logs_exports = ["postgresql"]

  # Pinned so a cert rotation is a deliberate change, verifiable against the CA bundle clients carry.
  ca_cert_identifier = var.ca_cert_identifier

  tags = var.tags
}

# ---------- RDS Proxy ----------

data "aws_iam_policy_document" "proxy_trust" {
  statement {
    sid     = "RdsAssumesThisRole"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["rds.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "proxy_secret_read" {
  statement {
    sid       = "ReadMasterCredential"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.master.arn]
  }

  statement {
    sid       = "DecryptMasterCredential"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [var.kms_key_arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${var.region}.amazonaws.com"]
    }
  }
}

# Minted here because the deploy role can never create IAM roles.
resource "aws_iam_role" "proxy" {
  name               = "oxide-${var.name}-proxy"
  description        = "RDS Proxy role for the resolver store. Reads the master credential secret."
  assume_role_policy = data.aws_iam_policy_document.proxy_trust.json
  tags               = var.tags
}

resource "aws_iam_role_policy" "proxy_secret_read" {
  name   = "credential-read"
  role   = aws_iam_role.proxy.id
  policy = data.aws_iam_policy_document.proxy_secret_read.json
}

resource "aws_db_proxy" "this" {
  name                   = "oxide-${var.name}"
  engine_family          = "POSTGRESQL"
  role_arn               = aws_iam_role.proxy.arn
  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.proxy.id]

  # The store holds sender↔recipient linkage, so a plaintext session is refused even inside the VPC. Clients verify
  # the proxy against a pinned AWS CA bundle rather than the public roots; operator sessions need `sslmode=verify-full`.
  require_tls         = true
  idle_client_timeout = 1800
  debug_logging       = false

  auth {
    auth_scheme = "SECRETS"
    iam_auth    = "DISABLED"
    secret_arn  = aws_secretsmanager_secret.master.arn
  }

  tags = var.tags

  depends_on = [aws_secretsmanager_secret_version.master]
}

resource "aws_db_proxy_default_target_group" "this" {
  db_proxy_name = aws_db_proxy.this.name

  connection_pool_config {
    # t4g.micro allows ~80 connections; the proxy is capped well below so operator sessions always have headroom.
    max_connections_percent      = 75
    max_idle_connections_percent = 50
    connection_borrow_timeout    = 10
  }
}

resource "aws_db_proxy_target" "this" {
  db_proxy_name          = aws_db_proxy.this.name
  target_group_name      = aws_db_proxy_default_target_group.this.name
  db_instance_identifier = aws_db_instance.this.identifier
}
