output "api_endpoint" {
  description = "Public HTTPS base URL of the gateway. The CloudFront domain that fronts the API Gateway, so viewers hit the WAF-protected edge; the on-chain resolver record points at this. No trailing slash; consumers append /{sender}/{data}.json."
  value       = "https://${aws_cloudfront_distribution.this.domain_name}"
}

output "api_origin_endpoint" {
  description = "Internal API Gateway HTTPS base URL — the origin CloudFront forwards to. Deploy smoke checks hit this directly instead of going through the CDN so they do not have to wait for CloudFront propagation."
  value       = aws_apigatewayv2_stage.default.invoke_url
}

output "api_execution_arn" {
  description = "API execution ARN. The deploy's lambda add-permission scopes its source ARN to `<this>/*/*`."
  value       = aws_apigatewayv2_api.this.execution_arn
}

output "api_id" {
  description = "HTTP API ID. CloudWatch API Gateway alarms use it as a metric dimension."
  value       = aws_apigatewayv2_api.this.id
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution ID for the public gateway edge."
  value       = aws_cloudfront_distribution.this.id
}

output "cloudfront_domain_name" {
  description = "CloudFront domain name for external health checks."
  value       = aws_cloudfront_distribution.this.domain_name
}

output "integration_id" {
  description = "The AWS_PROXY integration's id. The deploy stage reads the integration's current target with `apigatewayv2 get-integration` to decide whether the legacy unqualified invoke permission is safe to remove (rollout item 3)."
  value       = aws_apigatewayv2_integration.this.id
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
