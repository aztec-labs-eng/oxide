output "fleet_id" { value = var.fleet_id }
output "router_url" { value = "https://${aws_route53_record.router.fqdn}" }
output "registrar_secret_arn" { value = aws_secretsmanager_secret.registrar.arn }
output "secret_arns" {
  value = {
    (jsondecode(file("${path.module}/../env.json")).secrets.TEE_REGISTRAR_FUNDED_KEYS.secretName) = aws_secretsmanager_secret.registrar.arn
  }
}
output "registrar_service_name" { value = aws_ecs_service.registrar.name }
output "router_service_name" { value = aws_ecs_service.router.name }
output "operator_read_policy_arn" { value = aws_iam_policy.operator.arn }
output "lifecycle_queue_url" { value = aws_sqs_queue.lifecycle.id }
output "lifecycle_dead_letter_queue_url" { value = aws_sqs_queue.dead_letter.id }
