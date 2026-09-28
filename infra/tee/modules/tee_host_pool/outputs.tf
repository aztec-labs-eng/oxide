output "autoscaling_group_name" { value = aws_autoscaling_group.host.name }
output "launch_template_id" { value = aws_launch_template.host.id }
output "host_role_arn" { value = aws_iam_role.host.arn }
output "host_log_group_name" { value = aws_cloudwatch_log_group.host.name }
output "admission_lifecycle_hook_name" { value = "tee-admission" }
output "drain_lifecycle_hook_name" { value = "tee-drain" }
