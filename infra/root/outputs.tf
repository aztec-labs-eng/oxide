output "resolver_state_bucket" {
  value = aws_s3_bucket.this["resolver"].id
}

output "relayer_state_bucket" {
  value = aws_s3_bucket.this["relayer"].id
}

output "tee_state_bucket" {
  value = aws_s3_bucket.this["tee"].id
}

output "observer_state_bucket" {
  value = aws_s3_bucket.this["observer"].id
}

output "log_forwarder_state_bucket" {
  value = aws_s3_bucket.this["log-forwarder"].id
}

output "public_registry_state_bucket" {
  value = aws_s3_bucket.this["public-registry"].id
}

output "state_kms_key_arn" {
  value = aws_kms_key.state.arn
}

output "etherplan_backend" {
  value = {
    region        = local.aws_region
    tableName     = aws_dynamodb_table.etherplan.name
    bucket        = aws_s3_bucket.this["etherplan"].id
    kmsKeyId      = aws_kms_key.etherplan.arn
    confirmations = "REVIEW_PER_CHAIN_TARGET"
  }
}

output "releases_bucket" {
  value = aws_s3_bucket.this["releases"].id
}

output "releases_kms_key_arn" {
  value = aws_kms_key.releases.arn
}

output "tee_service_ecr_repositories" {
  value = { for name, repository in aws_ecr_repository.tee_service : name => repository.repository_url }
}

output "shared_service_ecr_repositories" {
  value = { for name, repository in aws_ecr_repository.shared_service : name => repository.repository_url }
}

output "parent_zone_id" {
  value = data.aws_route53_zone.parent.zone_id
}

output "manifest_base_url" {
  value = "https://${local.manifest_hostname}/"
}

output "manifest_s3_prefix" {
  value = "manifest/"
}

output "manifest_distribution_id" {
  value = aws_cloudfront_distribution.manifest.id
}

output "manifest_certificate_arn" {
  value = aws_acm_certificate_validation.manifest.certificate_arn
}

output "tee_ingress_certificate_arn" {
  value = aws_acm_certificate_validation.tee_ingress.certificate_arn
}

output "alerts_topic_arn" {
  value = aws_sns_topic.alerts.arn
}

output "tee_host_ami_id" {
  value       = local.tee_host_ami_id
  description = "Current shared TEE parent-host AMI in the environment's region."
}

output "network_vpc_id" {
  value       = local.network.vpc_id
  description = "VPC shared by all units in this environment."
}

output "network_ssm_parameter" {
  value       = aws_ssm_parameter.environment.name
  description = "Environment network handoff published by the owner root."
}

output "ci_role_arn" {
  value       = aws_iam_role.ci.arn
  description = "GitHub Actions OIDC deployment role for this environment."
}
