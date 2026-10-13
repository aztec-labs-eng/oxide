resource "aws_dynamodb_table" "claims" {
  name                        = "${local.name}-fleet-claims"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "InstanceId"
  deletion_protection_enabled = true
  attribute {
    name = "InstanceId"
    type = "S"
  }
  point_in_time_recovery { enabled = true }
  server_side_encryption { enabled = true }
}

resource "aws_dynamodb_table" "jobs" {
  name                        = "${local.name}-fleet-jobs"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "InstanceId"
  range_key                   = "TeeAddress"
  deletion_protection_enabled = true
  attribute {
    name = "InstanceId"
    type = "S"
  }
  attribute {
    name = "TeeAddress"
    type = "S"
  }
  point_in_time_recovery { enabled = true }
  server_side_encryption { enabled = true }
}

# One lease row per L1 sender. ECS overlaps registrar tasks on deploy, and both would take the same nonce.
resource "aws_dynamodb_table" "l1_lock" {
  name         = "${local.name}-fleet-l1-lock"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockId"
  attribute {
    name = "LockId"
    type = "S"
  }
  server_side_encryption { enabled = true }
}

resource "aws_dynamodb_table" "ip_budget" {
  name         = "${local.name}-router-ip-budget"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "IpWindow"
  attribute {
    name = "IpWindow"
    type = "S"
  }
  ttl {
    attribute_name = "ExpiresAt"
    enabled        = true
  }
  point_in_time_recovery { enabled = true }
  server_side_encryption { enabled = true }
}

resource "aws_ssm_parameter" "ip_budget_mb" {
  name  = "${local.ssm_prefix}/tee/${var.fleet_id}/router/ip-budget-mb"
  type  = "String"
  value = tostring(var.router_ip_budget_mb)
}

# Terraform creates the registrar's unit secret containers but never receives key values.
resource "aws_kms_key" "registrar" {
  description             = "Registrar funded key secret"
  deletion_window_in_days = 30
  enable_key_rotation     = true
}

resource "aws_kms_alias" "registrar" {
  name          = "alias/${local.name}-registrar"
  target_key_id = aws_kms_key.registrar.key_id
}

resource "aws_secretsmanager_secret" "registrar" {
  for_each = toset([
    for secret in values(jsondecode(file("${path.module}/../env.json")).secrets) : secret.secretName
    if can(secret.secretName)
  ])
  name                    = "${local.name}/${each.key}"
  kms_key_id              = aws_kms_key.registrar.arn
  recovery_window_in_days = 30
}

data "aws_secretsmanager_secret" "shared" {
  for_each = toset([
    for secret in values(jsondecode(file("${path.module}/../env.json")).secrets) :
    jsondecode(file("${path.module}/../../root/env.json")).secrets[secret.ref].secretName
    if can(secret.ref)
  ])
  name = "oxide/${var.environment}/shared/${each.key}"
}

data "aws_kms_key" "shared_secrets" {
  key_id = "alias/oxide-${var.environment}-deployment-secrets"
}
