output "launch_template_id" {
  description = "Launch template ID. The per-version deploy passes this to `ec2:RunInstances` (one instance per version)."
  value       = aws_launch_template.this.id
}

output "launch_template_arn" {
  description = "Launch template ARN. Use in the deploy role's RunInstances condition."
  value       = aws_launch_template.this.arn
}

output "launch_template_latest_version" {
  description = "Latest numeric version of the launch template. The per-version deploy can pin this or use `$Latest`."
  value       = aws_launch_template.this.latest_version
}

output "security_group_id" {
  description = "Security group attached to launched hosts."
  value       = aws_security_group.this.id
}

output "host_role_name" {
  description = "EC2 host role name (`oxide-<name>-host`)."
  value       = aws_iam_role.host.name
}

output "host_role_arn" {
  description = "EC2 host role ARN. The deploy role's `iam:PassRole` is scoped to this."
  value       = aws_iam_role.host.arn
}

output "instance_profile_name" {
  description = "Instance profile name (matches the role name)."
  value       = aws_iam_instance_profile.this.name
}

output "instance_profile_arn" {
  description = "Instance profile ARN. The deploy role's `iam:PassRole` references the role; RunInstances references this profile."
  value       = aws_iam_instance_profile.this.arn
}
