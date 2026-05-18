output "instance_id" {
  description = "EC2 instance ID. Use with `aws ssm start-session --target <id>`."
  value       = aws_instance.this.id
}

output "private_ip" {
  description = "Private IP inside the VPC."
  value       = aws_instance.this.private_ip
}

output "public_ip" {
  description = "Public IP — the EIP when allocate_eip=true, otherwise the auto-assigned ephemeral IP."
  value       = var.allocate_eip ? try(aws_eip.this[0].public_ip, null) : aws_instance.this.public_ip
}

output "security_group_id" {
  description = "Security group attached to the instance."
  value       = aws_security_group.this.id
}

output "iam_role_name" {
  description = "Role name (`oxide-<name>-host`)."
  value       = module.role.name
}

output "iam_role_arn" {
  description = "Role ARN."
  value       = module.role.arn
}

output "instance_profile_name" {
  description = "Instance profile name (matches role name)."
  value       = aws_iam_instance_profile.this.name
}

output "proxy_url" {
  description = "Cosmetic helper — the URL clients hit. Drop into TEE_ENCLAVE_HTTP_URL after the first deploy."
  value       = "http://${var.allocate_eip ? try(aws_eip.this[0].public_ip, "TBD") : aws_instance.this.public_ip}:${var.proxy_port}/rpc"
}

output "ssh_command" {
  description = "Cosmetic copy-paste SSH command."
  value       = "ssh -i ~/.ssh/${var.key_name}.pem ec2-user@${var.allocate_eip ? try(aws_eip.this[0].public_ip, "TBD") : aws_instance.this.public_ip}"
}
