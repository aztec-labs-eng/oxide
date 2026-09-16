output "enclave_url" {
  description = "Public RPC endpoint of the version's fleet; published to clients as the enclave URL."
  value       = "${local.enclave_origin}/rpc"
}

output "fleet" {
  description = "Per-version fleet handles, recorded as the version's `fleet` SSM record and read back by a teardown."
  value = {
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
