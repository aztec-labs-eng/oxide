# Deployment workflows read these root-owned values from SSM.
locals {
  deploy_parameters = {
    RELEASE_BUCKET               = aws_s3_bucket.this["releases"].id
    RELAYER_STATE_BUCKET         = aws_s3_bucket.this["relayer"].id
    RESOLVER_STATE_BUCKET        = aws_s3_bucket.this["resolver"].id
    TEE_STATE_BUCKET             = aws_s3_bucket.this["tee"].id
    OBSERVER_STATE_BUCKET        = aws_s3_bucket.this["observer"].id
    LOG_FORWARDER_STATE_BUCKET   = aws_s3_bucket.this["log-forwarder"].id
    PUBLIC_REGISTRY_STATE_BUCKET = aws_s3_bucket.this["public-registry"].id
    RELEASES_KMS_KEY_ARN         = aws_kms_key.releases.arn
    IMAGE_BUILD_CACHE_REPOSITORY = aws_ecr_repository.build_cache.repository_url
    TEE_REGISTRAR_ECR_REPOSITORY = aws_ecr_repository.tee_service["registrar"].repository_url
    TEE_ROUTER_ECR_REPOSITORY    = aws_ecr_repository.tee_service["router"].repository_url
    L1_OBSERVER_ECR_REPOSITORY   = aws_ecr_repository.l1_observer.repository_url
    ALERTS_TOPIC_ARN             = aws_sns_topic.alerts.arn
  }
}

resource "aws_ssm_parameter" "deploy" {
  for_each = local.deploy_parameters

  name  = "${local.ssm_prefix}/deploy/${each.key}"
  type  = "String"
  value = each.value
}
