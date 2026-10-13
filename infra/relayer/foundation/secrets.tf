resource "aws_kms_key" "secrets" {
  description             = "${local.name} secret containers"
  deletion_window_in_days = 30
  enable_key_rotation     = true
}
resource "aws_kms_alias" "secrets" {
  name          = "alias/${local.name}-secrets"
  target_key_id = aws_kms_key.secrets.key_id
}

locals {
  env_secrets  = jsondecode(file("${path.module}/../env.json")).secrets
  secret_names = toset([for secret in values(local.env_secrets) : secret.secretName if can(secret.secretName)])
  shared_secret_slots = {
    for key, secret in local.env_secrets :
    secret.slot => jsondecode(file("${path.module}/../../root/env.json")).secrets[secret.ref].secretName
    if can(secret.ref) && can(secret.slot)
  }
}
resource "aws_secretsmanager_secret" "relayer" {
  for_each                = local.secret_names
  name                    = "${local.name}/${each.key}"
  kms_key_id              = aws_kms_key.secrets.arn
  recovery_window_in_days = 30
}

data "aws_secretsmanager_secret" "shared" {
  for_each = toset(values(local.shared_secret_slots))
  name     = "oxide/${var.environment}/shared/${each.key}"
}

data "aws_kms_key" "shared_secrets" {
  key_id = "alias/oxide-${var.environment}-deployment-secrets"
}
