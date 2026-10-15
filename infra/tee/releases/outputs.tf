output "fleet_id" { value = var.fleet_id }
output "host_id" { value = var.host_id }
output "host_ami_id" { value = var.hosts[var.host_id].ami_id }
output "host_ref" { value = var.hosts[var.host_id].ref }
output "autoscaling_group_names" { value = { for id, pool in module.host_pool : id => pool.autoscaling_group_name } }
output "host_role_arns" { value = { for id, pool in module.host_pool : id => pool.host_role_arn } }
output "admission_lifecycle_hook_names" { value = { for id, pool in module.host_pool : id => pool.admission_lifecycle_hook_name } }
output "drain_lifecycle_hook_names" { value = { for id, pool in module.host_pool : id => pool.drain_lifecycle_hook_name } }
output "host_shape" {
  value = {
    instance_type      = var.instance_type
    desired_capacity   = var.desired_capacity
    max_size           = local.max_size
    enclave_cpu_count  = var.enclave_cpu_count
    enclave_memory_mib = var.enclave_memory_mib
  }
}
