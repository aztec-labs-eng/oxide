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
  secret_names = toset([for secret in values(jsondecode(file("${path.module}/../env.json")).secrets) : secret.secretName])
}
resource "aws_secretsmanager_secret" "relayer" {
  for_each                = local.secret_names
  name                    = "${local.name}/${each.key}"
  kms_key_id              = aws_kms_key.secrets.arn
  recovery_window_in_days = 30
}
