output "host_role_name" {
  description = "EC2 host role name (`oxide-<name>-host`). The tee-fleet module attaches its inline policy to this."
  value       = aws_iam_role.host.name
}

output "host_role_arn" {
  description = "EC2 host role ARN. The deploy role's `iam:PassRole` is scoped to this."
  value       = aws_iam_role.host.arn
}

output "instance_profile_arn" {
  description = "Instance profile ARN, carried on the fleet's per-version launch template."
  value       = aws_iam_instance_profile.this.arn
}
