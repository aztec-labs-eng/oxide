output "arn" {
  description = "ARN of the boundary policy. Pass to a role's `permissions_boundary`."
  value       = aws_iam_policy.this.arn
}
