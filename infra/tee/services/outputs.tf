output "fleet_id" { value = var.fleet_id }
output "registrar_image" { value = var.registrar_image }
output "router_image" { value = var.router_image }
output "registrar_task_definition_arn" { value = aws_ecs_task_definition.registrar.arn }
output "router_task_definition_arn" { value = aws_ecs_task_definition.router.arn }
output "core_ref" { value = var.releases[0].core }
output "host_ref" { value = var.releases[0].host_release }
output "router_url" { value = "https://${aws_route53_record.router.fqdn}" }
output "registrar_secret_arn" { value = aws_secretsmanager_secret.registrar.arn }
output "secret_arns" {
  value = {
    (jsondecode(file("${path.module}/../env.json")).secrets.TEE_REGISTRAR_FUNDED_KEYS.secretName) = aws_secretsmanager_secret.registrar.arn
  }
}
output "cluster_name" { value = aws_ecs_cluster.fleet.name }
output "identity_registry_table" { value = local.platform.identity_registry_table }
output "registrar_service_name" { value = aws_ecs_service.registrar.name }
output "router_service_name" { value = aws_ecs_service.router.name }
output "operator_read_policy_arn" { value = aws_iam_policy.operator.arn }
output "lifecycle_queue_url" { value = aws_sqs_queue.lifecycle.id }
output "lifecycle_dead_letter_queue_url" { value = aws_sqs_queue.dead_letter.id }
