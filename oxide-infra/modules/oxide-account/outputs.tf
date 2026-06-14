output "account_id" {
  description = "Account ID that this baseline was applied against."
  value       = data.aws_caller_identity.current.account_id
}

output "default_tags" {
  description = "Tag map applied to every resource the module creates. Re-exposed so callers can merge it into their own resources."
  value       = local.default_tags
}
