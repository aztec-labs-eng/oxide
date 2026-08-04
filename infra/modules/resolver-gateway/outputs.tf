output "api_endpoint" {
  description = "Public HTTPS base URL of the gateway. No trailing slash; consumers append /{sender}/{data}.json."
  value       = aws_apigatewayv2_stage.default.invoke_url
}

output "api_execution_arn" {
  description = "API execution ARN. The deploy's lambda add-permission scopes its source ARN to `<this>/*/*`."
  value       = aws_apigatewayv2_api.this.execution_arn
}

output "function_name" {
  description = "Name the deploy stage script creates/updates the function under."
  value       = local.function_name
}

output "execution_role_arn" {
  description = "Execution role ARN. The deploy role's iam:PassRole is scoped to this."
  value       = aws_iam_role.execution.arn
}

output "security_group_id" {
  description = "Security group the function's ENIs attach to. Admitted by the store and cache."
  value       = aws_security_group.this.id
}
