output "enclave_url" {
  description = "Public RPC endpoint of the version's fleet; published to clients as the enclave URL."
  value       = "${local.enclave_origin}/rpc"
}

output "fleet" {
  description = "Per-version fleet handles, recorded in the version's runtime inputs."
  value       = local.fleet_output
}
