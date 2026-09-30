output "fleet_id" { value = var.fleet_id }
output "host_id" { value = var.host_id }
output "host_ami_id" { value = var.hosts[var.host_id].ami_id }
output "host_ref" { value = var.hosts[var.host_id].ref }
output "autoscaling_group_names" { value = { for id, pool in module.host_pool : id => pool.autoscaling_group_name } }
output "host_role_arns" { value = { for id, pool in module.host_pool : id => pool.host_role_arn } }
output "admission_lifecycle_hook_names" { value = { for id, pool in module.host_pool : id => pool.admission_lifecycle_hook_name } }
output "drain_lifecycle_hook_names" { value = { for id, pool in module.host_pool : id => pool.drain_lifecycle_hook_name } }
