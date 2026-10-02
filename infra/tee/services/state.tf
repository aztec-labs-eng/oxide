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
  name  = "/oxide/${var.environment}/tee/${var.fleet_id}/router/ip-budget-mb"
  type  = "String"
  value = tostring(var.router_ip_budget_mb)
}

# Terraform creates the custody path, but never receives funded key values.
# Operators seed a JSON secret with L1_RPC_URL, L1_PRIVATE_KEY, AZTEC_NODE_URL,
# AZTEC_OPERATOR_SECRET, and AZTEC_OPERATOR_SALT before starting the service.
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
  name                    = "${local.name}/${jsondecode(file("${path.module}/../env.json")).secrets.TEE_REGISTRAR_FUNDED_KEYS.secretName}"
  kms_key_id              = aws_kms_key.registrar.arn
  recovery_window_in_days = 30
}
