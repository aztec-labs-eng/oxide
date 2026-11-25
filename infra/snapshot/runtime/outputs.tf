output "instance_id" { value = aws_instance.snapshot.id }
output "environment" { value = var.environment }
output "rollup_version" { value = var.rollup_version }
output "pinned_block" { value = var.pinned_block }
output "public_url" { value = "https://${local.public_domain}" }
output "state_volume_id" { value = aws_ebs_volume.state.id }
output "release_parameter_name" { value = aws_ssm_parameter.release.name }
output "image_uri" { value = local.image_uri }
output "alarm_names" {
  value = concat(
    [
      aws_cloudwatch_metric_alarm.instance.alarm_name,
      aws_cloudwatch_metric_alarm.service.alarm_name,
      aws_cloudwatch_metric_alarm.endpoint.alarm_name,
      aws_cloudwatch_metric_alarm.disk_free.alarm_name,
      aws_cloudwatch_metric_alarm.target_5xx.alarm_name,
      aws_cloudwatch_metric_alarm.cloudfront_5xx.alarm_name,
      aws_cloudwatch_metric_alarm.elb_5xx.alarm_name,
      aws_cloudwatch_metric_alarm.public.alarm_name,
    ],
    [for alarm in aws_cloudwatch_metric_alarm.waf_blocked : alarm.alarm_name],
  )
}
