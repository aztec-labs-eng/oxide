resource "aws_lambda_function" "gateway" {
  function_name                  = "${local.short}-gateway"
  role                           = local.foundation.gateway_role_arn
  package_type                   = "Image"
  image_uri                      = local.image_uri
  architectures                  = ["x86_64"]
  memory_size                    = var.gateway_memory_mb
  timeout                        = var.gateway_timeout_seconds
  reserved_concurrent_executions = var.gateway_reserved_concurrency
  publish                        = true
  vpc_config {
    subnet_ids         = local.foundation.service_subnet_ids
    security_group_ids = [local.foundation.gateway_security_group_id]
  }
  environment {
    variables = {
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT         = local.foundation.otel_metrics_endpoint_url
      OTEL_RESOURCE_ATTRIBUTES                    = "service.version=${local.service_version}"
      LOG_JSON                                    = "1"
      OXIDE_RESOLVER_MODE                         = "gateway"
      OXIDE_RESOLVER_OPERATOR_ID                  = var.operator_id
      OXIDE_RESOLVER_HTTP_HOST                    = "0.0.0.0"
      OXIDE_RESOLVER_PROXY_KIND                   = "cloudfront"
      OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS        = var.name_registry_address
      OXIDE_RESOLVER_ADDRESS                      = var.resolver_address
      OXIDE_RESOLVER_DEPOSIT_SIPA_FACTORY_ADDRESS = var.deposit_sipa_factory_address
      OXIDE_RESOLVER_DEPOSIT_TOKENS               = join(",", var.deposit_token_addresses)
      OXIDE_RESOLVER_DB_SCHEMA                    = var.db_schema
      OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR       = tostring(var.requests_per_hour)
      OXIDE_RESOLVER_PROVER_THREADS               = tostring(var.gateway_prover_threads)
      OXIDE_RESOLVER_PRIVATE_KEY_SECRET_ID        = local.foundation.secret_arns["circuit-key"]
      OXIDE_RESOLVER_DB_URL_SECRET_ID             = local.foundation.secret_arns["db-url"]
      OXIDE_RESOLVER_REDIS_URL_SECRET_ID          = local.foundation.secret_arns["valkey-url"]
      OXIDE_RESOLVER_L1_RPC_URL_SECRET_ID         = local.foundation.secret_arns["l1-rpc-url"]
    }
  }
}
resource "aws_lambda_alias" "gateway" {
  name             = "live"
  function_name    = aws_lambda_function.gateway.function_name
  function_version = aws_lambda_function.gateway.version
}
resource "aws_lambda_provisioned_concurrency_config" "gateway" {
  count                             = var.gateway_provisioned_concurrency > 0 ? 1 : 0
  function_name                     = aws_lambda_alias.gateway.function_name
  qualifier                         = aws_lambda_alias.gateway.name
  provisioned_concurrent_executions = var.gateway_provisioned_concurrency
}
