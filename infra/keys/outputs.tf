output "keys" {
  description = "Provisioned signing keys: ARN, alias, derived address and public key."
  value = {
    for id, k in module.signing_key : id => {
      arn                   = k.key_arn
      alias                 = k.alias
      address               = k.ethereum_address
      public_key            = k.public_key
      public_key_compressed = k.public_key_compressed
      byok                  = k.byok
    }
  }
}

output "ci_role_arns" {
  description = "CI roles created for keys carrying a github block. Empty on prod by design."
  value       = { for id, a in module.signing_access : id => a.github_role_arn if a.github_role_arn != null }
}

output "inventory" {
  description = "Every registry entry including keys this root does not create — what the drift check diffs against."
  value       = module.registry.keys
}
