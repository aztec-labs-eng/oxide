output "aws_region" { value = var.aws_region }
output "environment" { value = var.environment }
output "vpc_id" { value = local.network.vpc_id }
output "public_subnet_ids" { value = local.network.public_subnet_ids }
output "service_subnet_ids" { value = local.network.service_subnet_ids }
output "host_security_group_id" { value = aws_security_group.host.id }
output "repository_url" { value = data.aws_ecr_repository.snapshot.repository_url }
output "repository_arn" { value = data.aws_ecr_repository.snapshot.arn }
output "log_group_name" { value = aws_cloudwatch_log_group.snapshot.name }
output "log_group_arn" { value = aws_cloudwatch_log_group.snapshot.arn }
output "archive_bucket" { value = module.archives.id }
output "archive_bucket_arn" { value = module.archives.arn }
output "archive_kms_key_arn" { value = aws_kms_key.archives.arn }
output "archive_public_url" {
  value = var.archive_public_read ? "https://${aws_cloudfront_distribution.archives[0].domain_name}" : null
}
