locals {
  deployment_secret_names = toset([
    for secret in values(jsondecode(file("${path.module}/env.json")).secrets) : secret.secretName
    if secret.scope == "environment" && !contains(keys(secret), "ref")
  ])
}

resource "aws_kms_key" "deployment_secrets" {
  description             = "Shared deployment secrets for ${var.environment}"
  deletion_window_in_days = 30
  enable_key_rotation     = true
}

resource "aws_kms_alias" "deployment_secrets" {
  name          = "alias/oxide-${var.environment}-deployment-secrets"
  target_key_id = aws_kms_key.deployment_secrets.key_id
}

resource "aws_secretsmanager_secret" "deployment" {
  for_each                = local.deployment_secret_names
  name                    = "oxide/${var.environment}/shared/${each.key}"
  kms_key_id              = aws_kms_key.deployment_secrets.arn
  recovery_window_in_days = 30
}

output "deployment_secret_arns" {
  value = { for name, secret in aws_secretsmanager_secret.deployment : name => secret.arn }
}

output "deployment_secrets_kms_key_arn" {
  value = aws_kms_key.deployment_secrets.arn
}
