output "fleet_id" { value = var.fleet_id }
output "registrar_image" { value = var.registrar_image }
output "router_image" { value = var.router_image }
output "registrar_task_definition_arn" { value = aws_ecs_task_definition.registrar.arn }
output "router_task_definition_arn" { value = aws_ecs_task_definition.router.arn }
output "bridge_factory_ref" { value = var.bridge_factory }
output "tee_registry" { value = var.tee_registry.address }
output "host_ref" { value = var.releases[0].host_release }
output "router_url" { value = "https://${aws_route53_record.router.fqdn}" }
output "secret_arns" {
  value = { for name, secret in aws_secretsmanager_secret.registrar : name => secret.arn }
}
output "cluster_name" { value = aws_ecs_cluster.fleet.name }
output "identity_registry_table" { value = local.platform.identity_registry_table }
output "registrar_service_name" { value = aws_ecs_service.registrar.name }
output "router_service_name" { value = aws_ecs_service.router.name }
output "operator_read_policy_arn" { value = aws_iam_policy.operator.arn }
output "lifecycle_queue_url" { value = aws_sqs_queue.lifecycle.id }
output "lifecycle_dead_letter_queue_url" { value = aws_sqs_queue.dead_letter.id }
