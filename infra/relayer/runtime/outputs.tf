output "instance_id" { value = aws_instance.relayer.id }
output "environment" { value = var.environment }
output "relayer_id" { value = var.relayer_id }
output "portal" { value = lower(var.portal) }
output "major_version" { value = var.major_version }
output "rollup_version" { value = var.rollup_version }
output "manifest_url" { value = var.manifest_url }
output "policy" { value = var.policy }
output "served_portals" { value = [for portal in var.served_portals : lower(portal)] }
output "state_volume_id" { value = aws_ebs_volume.state.id }
output "release_parameter_name" { value = aws_ssm_parameter.release.name }
output "image_uri" { value = local.image_uri }
output "alarm_names" {
  value = [aws_cloudwatch_metric_alarm.instance.alarm_name, aws_cloudwatch_metric_alarm.healthy.alarm_name, aws_cloudwatch_metric_alarm.cursor_age.alarm_name, aws_cloudwatch_metric_alarm.disk_free.alarm_name]
}
