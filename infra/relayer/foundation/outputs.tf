output "aws_region" { value = var.aws_region }
output "environment" { value = var.environment }
output "relayer_id" { value = var.relayer_id }
output "vpc_id" { value = local.network.vpc_id }
output "public_subnet_ids" { value = local.network.public_subnet_ids }
output "service_subnet_ids" { value = local.network.service_subnet_ids }
output "relayer_security_group_id" { value = aws_security_group.relayer.id }
output "repository_url" { value = data.aws_ecr_repository.relayer.repository_url }
output "repository_arn" { value = data.aws_ecr_repository.relayer.arn }
output "log_group_name" { value = aws_cloudwatch_log_group.relayer.name }
output "log_group_arn" { value = aws_cloudwatch_log_group.relayer.arn }
output "otel_metrics_endpoint_url" { value = data.aws_ssm_parameter.otel_collector_endpoint.insecure_value }
output "secret_arns" {
  value = merge(
    { for name, secret in aws_secretsmanager_secret.relayer : name => secret.arn },
    { for slot, name in local.shared_secret_slots : slot => data.aws_secretsmanager_secret.shared[name].arn }
  )
}
output "secrets_kms_key_arn" { value = aws_kms_key.secrets.arn }
output "shared_secrets_kms_key_arn" { value = data.aws_kms_key.shared_secrets.arn }
