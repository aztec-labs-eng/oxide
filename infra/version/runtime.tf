variable "runtime_inputs" {
  type    = string
  default = null
}

variable "pcr0" {
  type    = string
  default = null
}

locals {
  fleet_output = {
    asgName             = aws_autoscaling_group.fleet.name
    launchTemplateId    = aws_launch_template.fleet.id
    albArn              = aws_lb.fleet.arn
    albDns              = aws_lb.fleet.dns_name
    targetGroupArn      = aws_lb_target_group.fleet.arn
    cloudMapServiceId   = aws_service_discovery_service.tee.id
    routerServiceName   = aws_ecs_service.router.name
    registrarLambdaName = aws_lambda_function.registrar.function_name
    eventRuleName       = aws_cloudwatch_event_rule.registrar.name
    eifS3Key            = var.eif_s3_key # gitleaks:allow — an S3 object key, not a credential
    eifSha256           = var.eif_sha256
    bundleS3Key         = var.bundle_s3_key
    proxyImage          = var.proxy_image
    routerImage         = var.router_image
    registrarImage      = var.registrar_image
    dnsHostname         = local.https ? local.fleet_hostname : null
    dnsHostedZoneId     = local.https ? local.hosted_zone_id : null
  }
}

resource "aws_ssm_parameter" "desired_runtime" {
  count = var.runtime_inputs == null ? 0 : 1
  name  = "/oxide/${var.deployment_env}/versions/${var.version_name}/desired-runtime"
  type  = "String"
  tier  = "Advanced"
  value = jsonencode(merge(jsondecode(var.runtime_inputs), {
    values = merge(jsondecode(var.runtime_inputs).values, {
      "/oxide/${var.deployment_env}/versions/${var.version_name}/fleet"       = jsonencode(merge(local.fleet_output, { tag = "eif-${var.eif_sha256}" }))
      "/oxide/${var.deployment_env}/versions/${var.version_name}/pcr0"        = var.pcr0
      "/oxide/${var.deployment_env}/versions/${var.version_name}/enclave-url" = "${local.enclave_origin}/rpc"
    })
  }))
}
