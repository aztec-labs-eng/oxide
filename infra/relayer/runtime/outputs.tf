output "instance_id" { value = aws_instance.relayer.id }
output "environment" { value = var.environment }
output "relayer_id" { value = var.relayer_id }
output "portal_address" { value = lower(var.portal_address) }
output "payout_token" { value = lower(var.payout_token) }
output "receipts" { value = var.receipts }
output "deployment_env_manifest_url" { value = var.deployment_env_manifest_url == null ? "" : var.deployment_env_manifest_url }
output "submission_enabled" { value = var.submission_enabled }
output "state_volume_id" { value = aws_ebs_volume.state.id }
output "release_parameter_name" { value = aws_ssm_parameter.release.name }
output "image_uri" { value = local.image_uri }
output "alarm_names" {
  value = [aws_cloudwatch_metric_alarm.instance.alarm_name, aws_cloudwatch_metric_alarm.healthy.alarm_name, aws_cloudwatch_metric_alarm.cursor_age.alarm_name, aws_cloudwatch_metric_alarm.disk_free.alarm_name]
}
