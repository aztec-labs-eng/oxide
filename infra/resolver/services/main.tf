

module "account" {
  source     = "../../modules/oxide-account"
  account_id = local.account_id
  env_name   = var.env_name
}


resource "aws_lambda_function" "resolver_gateway" {
  # checkov:skip=CKV_AWS_272:Lambda code signing does not support container images.
  # checkov:skip=CKV_AWS_116:CCIP requests are synchronous; failures return directly to callers.
  function_name = data.aws_ssm_parameter.gateway_function_name.insecure_value
  description   = "ENS CCIP gateway for ${var.env_name}. Proves and signs one resolution per invocation."
  role          = data.aws_ssm_parameter.gateway_execution_role_arn.insecure_value

  package_type = "Image"
  image_uri    = var.resolver_gateway_image

  memory_size = var.memory_size_mb
  timeout     = var.timeout_s

  kms_key_arn = data.aws_ssm_parameter.kms_key_arn.insecure_value

  reserved_concurrent_executions = tonumber(data.aws_ssm_parameter.gateway_reserved_concurrency.insecure_value)

  vpc_config {
    subnet_ids         = local.gateway_subnet_ids
    security_group_ids = [data.aws_ssm_parameter.gateway_security_group_id.insecure_value]
  }

  environment {
    variables = {
      OXIDE_RESOLVER_MODE      = "gateway"
      OXIDE_RESOLVER_HTTP_HOST = "127.0.0.1"
      OXIDE_RESOLVER_HTTP_PORT = "8081"

      OXIDE_RESOLVER_PROXY_KIND = "cloudfront"


      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = data.aws_ssm_parameter.otel_collector_endpoint.insecure_value

      OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS = var.account_registry_address
      OXIDE_RESOLVER_L1_RPC_URL               = var.l1_rpc_url
      OXIDE_RESOLVER_DEPOSIT_TOKENS           = var.deposit_tokens
      OXIDE_RESOLVER_PRIVATE_KEY_SECRET_ID    = local.gateway_secret_ids.private_key
      OXIDE_RESOLVER_DB_URL_SECRET_ID         = local.gateway_secret_ids.db_url
      OXIDE_RESOLVER_REDIS_URL_SECRET_ID      = local.gateway_secret_ids.redis_url
      OXIDE_RESOLVER_PROVER_THREADS           = tostring(var.prover_threads)
    }
  }
}

resource "aws_lambda_permission" "resolver_gateway_api" {
  statement_id  = "apigateway-invoke"
  function_name = aws_lambda_function.resolver_gateway.function_name
  action        = "lambda:InvokeFunction"
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${data.aws_ssm_parameter.gateway_api_execution_arn.insecure_value}/*/*"
}


resource "aws_instance" "service_host" {
  # checkov:skip=CKV_AWS_135:The shared launch template enables EBS optimization.
  # checkov:skip=CKV_AWS_126:Detailed monitoring is a launch-template concern.

  launch_template {
    id      = data.aws_ssm_parameter.svc_host_launch_template_id.insecure_value
    version = "$Latest"
  }

  tags = {
    Name         = "oxide-svc-${var.env_name}-host"
    "oxide:tier" = "svc-host"
  }

  lifecycle {
    ignore_changes = [launch_template]
  }
}

resource "aws_eip_association" "service_host" {
  instance_id         = aws_instance.service_host.id
  allocation_id       = data.aws_ssm_parameter.svc_host_eip_allocation_id.insecure_value
  allow_reassociation = true
}
