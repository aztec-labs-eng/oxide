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

output "function_name" {
  description = "Name the deploy stage script creates/updates the function under."
  value       = local.function_name
}

output "prover_function_name" {
  description = "Name the stage script gives the prover Lambda; its log group and role grant are provisioned here."
  value       = local.prover_function_name
}

output "execution_role_arn" {
  description = "Execution role ARN. The deploy role's iam:PassRole is scoped to this."
  value       = aws_iam_role.execution.arn
}

output "security_group_id" {
  description = "Security group the function's ENIs attach to. Admitted by the store and cache."
  value       = aws_security_group.this.id
}

output "proof_job_queue_url" {
  description = "URL of the interim proof-cache job queue. The gateway, prover, and watcher post to or read from it via OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL."
  value       = aws_sqs_queue.proof_jobs.url
}

output "proof_job_queue_arn" {
  description = "ARN of the proof-cache job queue. The deploy creates the prover's event source mapping against it, and the watcher host role is granted SendMessage on it."
  value       = aws_sqs_queue.proof_jobs.arn
}
