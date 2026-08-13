# The deploy reads these back and writes the ones the protocol cares about into the version's SSM
# scope (enclave-url, fleet) — SSM stays the runtime contract, this root stays its producer.

output "enclave_url" {
  description = "Public RPC endpoint for the version's fleet, published to clients as the enclave URL."
  value       = "http://${aws_lb.fleet.dns_name}/rpc"
}

output "asg_name" {
  description = "ASG 04-register raises to the deployment env floor once it has approved the PCR0."
  value       = aws_autoscaling_group.fleet.name
}

output "fleet" {
  description = "The version's fleet handles, recorded in SSM so ops tooling and teardown can find them without a plan."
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
  }
}

output "relayer_instance_id" {
  description = "The version's relayer host, staged by 06-relayer. Null where the deployment env profile runs no relayer."
  value       = var.enable_relayer_host ? aws_instance.relayer[0].id : null
}
