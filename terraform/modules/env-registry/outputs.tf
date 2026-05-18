output "env_registry" {
  description = "Closed-enum registry of every env, including its account ID + L1/L2 chain context. Consumed by yarn-project/scripts/src/generated/env-registry.json via a post-apply terraform output -json step."
  value       = local.registry
}

output "env_registry_json" {
  description = "Same content, pre-serialized so downstream tooling can write to a file with one shell call: `terraform output -raw env_registry_json > yarn-project/scripts/src/generated/env-registry.json`."
  value       = jsonencode(local.registry)
}
