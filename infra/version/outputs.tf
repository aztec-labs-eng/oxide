output "enclave_url" {
  description = "Public RPC endpoint of the version's fleet; published to clients as the enclave URL."
  value       = "${local.enclave_origin}/rpc"
}

output "fleet" {
  description = "Per-version fleet handles, recorded as the version's `fleet` SSM record and read back by a teardown."
  value       = local.fleet_output
}
