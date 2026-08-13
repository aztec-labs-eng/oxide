output "gateway_function_name" {
  description = "The gateway function this root manages. The deploy smoke-checks <api-endpoint>/health after applying."
  value       = aws_lambda_function.resolver_gateway.function_name
}

output "service_host_instance_id" {
  description = "The host the deploy stages account-service and the resolver watcher onto over SSM."
  value       = var.enable_service_host ? aws_instance.service_host[0].id : null
}

output "service_host_public_ip" {
  description = "The stable EIP account-service is reached at, after association."
  value       = var.enable_service_host ? aws_eip_association.service_host[0].public_ip : null
}
