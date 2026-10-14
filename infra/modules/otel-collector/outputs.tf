output "metrics_endpoint_url" {
  description = "Full OTLP/HTTP metrics URL. Producers set OTEL_EXPORTER_OTLP_METRICS_ENDPOINT to this verbatim (the metrics-specific variable takes the URL as-is; only the base OTEL_EXPORTER_OTLP_ENDPOINT variant appends the signal path)."
  value       = "http://${local.dns_name}:${var.otlp_port}/v1/metrics"
}

output "logs_endpoint_url" {
  description = "Full OTLP/HTTP logs URL. Only the global logs pipeline consumes logs, so a producer sends logs here only when global forwarding is on."
  value       = "http://${local.dns_name}:${var.otlp_port}/v1/logs"
}

output "log_group_names" {
  description = "Log groups the collector writes: its process logs and the two EMF groups. The log forwarder must not forward them."
  value       = [local.log_group_name, local.emf_log_group_name, local.emf_internal_log_group_name]
}

output "dns_name" {
  description = "Private DNS name of the collector. Resolvable in the namespace's VPC and every associated peer VPC."
  value       = local.dns_name
}

output "namespace_id" {
  description = "Cloud Map private DNS namespace id."
  value       = aws_service_discovery_private_dns_namespace.collector.id
}

output "security_group_id" {
  description = "Security group the collector task attaches. Ingress is the producer allowlist."
  value       = aws_security_group.collector.id
}

output "ecs_cluster_name" {
  description = "ECS cluster the collector service runs on."
  value       = aws_ecs_cluster.collector.name
}

output "ecs_service_name" {
  description = "Collector ECS service name. The alarm verification procedure scales this to zero and back."
  value       = aws_ecs_service.collector.name
}

output "task_role_arn" {
  description = "Collector task role ARN — the account's only metric-write identity (EMF log writes)."
  value       = aws_iam_role.task.arn
}
