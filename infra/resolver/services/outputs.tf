output "gateway_function_name" {
  description = "The gateway function this root manages. The deploy smoke-checks <api-endpoint>/health after applying."
  value       = aws_lambda_function.resolver_gateway.function_name
}

output "service_host_instance_id" {
  description = "The host the deploy stages account-service and the resolver watcher onto over SSM."
  value       = aws_instance.service_host.id
}

output "service_host_public_ip" {
  description = "The stable EIP account-service is reached at, after association."
  value       = aws_eip_association.service_host.public_ip
}
