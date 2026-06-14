output "account_id" {
  description = "Account ID that this baseline was applied against."
  value       = data.aws_caller_identity.current.account_id
}

output "default_tags" {
  description = "Tag map applied to every resource the module creates. Re-exposed so callers can merge it into their own resources."
  value       = local.default_tags
}

output "observability_role_arn" {
  description = "ARN of the cross-account observability viewer role, or null if not provisioned."
  value       = var.observability_account_id == "" ? null : aws_iam_role.observability_viewer[0].arn
}
