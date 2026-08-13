# oxide deployment-env compute
#
# The two long-lived pieces of an environment that need a container image or a running instance: the
# ENS CCIP gateway function and the shared off-chain service host. Both sit on substrate the account
# bootstrap owns (execution role, API, VPC, launch template, EIP) and both are applied by the
# deployment-env deploy once the service images exist.
#
# Everything that runs *on* the service host is still staged over SSM by the deploy — Terraform owns
# the instance, the deploy owns its units.

# =============================================================================
#  Account guard + default tags
# =============================================================================

module "account" {
  source              = "../modules/oxide-account"
  account_id          = local.account_id
  deployment_env_name = var.deployment_env_name
}

# =============================================================================
#  Resolver gateway function
# =============================================================================
#
# The elastic half of the resolver: stateless, behind the bootstrap's HTTP API, sharing the SQL store
# and rate-limiter cache with the singleton watcher on the service host. Spend is bounded by two
# knobs — the reserved concurrency here and the API stage's throttle in the bootstrap.

resource "aws_lambda_function" "resolver_gateway" {
  # checkov:skip=CKV_AWS_272:Code signing applies to zip packages; this is a container image, resolved to a digest at update time.
  # checkov:skip=CKV_AWS_116:A CCIP resolve is a synchronous request/response — a failed invoke returns to the caller, there is no async event to dead-letter.
  function_name = data.aws_ssm_parameter.gateway_function_name.insecure_value
  description   = "ENS CCIP gateway for ${var.deployment_env_name}. Proves and signs one resolution per invocation."
  role          = data.aws_ssm_parameter.gateway_execution_role_arn.insecure_value

  package_type = "Image"
  image_uri    = var.resolver_gateway_image

  memory_size = var.memory_size_mb
  timeout     = var.timeout_s

  # Lambda decrypts the environment as the execution role, which is granted decrypt on the app CMK but
  # not on the AWS-managed default key.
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

      # CloudFront fronts the API, so the caller's address is in CloudFront-Viewer-Address. Unset, the service falls
      # back to `apigw` in gateway mode and reads the last X-Forwarded-For entry, which behind CloudFront is an edge
      # address — every caller would then share one rate-limit bucket.
      OXIDE_RESOLVER_PROXY_KIND = "cloudfront"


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

# The bootstrap's API integration targets a constructed function ARN, so the API can exist before the
# function does; this grant is the other half. Terraform converges the statement, so an API replaced
# under a live function cannot leave a stale source ARN 403ing every invoke.
resource "aws_lambda_permission" "resolver_gateway_api" {
  statement_id  = "apigateway-invoke"
  function_name = aws_lambda_function.resolver_gateway.function_name
  action        = "lambda:InvokeFunction"
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${data.aws_ssm_parameter.gateway_api_execution_arn.insecure_value}/*/*"
}

# =============================================================================
#  Off-chain service host
# =============================================================================
#
# One host per deployment env, carrying account-service and the resolver's singleton deposit
# watcher/broadcaster. It registers with no load balancer: account-service is reached directly on the
# stable EIP and the watcher takes no inbound traffic at all.

resource "aws_instance" "service_host" {
  # checkov:skip=CKV_AWS_135:EBS optimization is set by the shared service-host launch template the bootstrap owns.
  # checkov:skip=CKV_AWS_126:Detailed monitoring is a launch-template concern.
  count = var.enable_service_host ? 1 : 0

  launch_template {
    id      = data.aws_ssm_parameter.svc_host_launch_template_id[0].insecure_value
    version = "$Latest"
  }

  tags = {
    Name         = "oxide-svc-${var.deployment_env_name}-host"
    "oxide:tier" = "svc-host"
  }

  # A bootstrap re-apply that bumps the shared launch template must not silently replace a host
  # carrying the resolver's scan cursor and the account service's live config. Rebuilding is a
  # deliberate `terraform apply -replace`, not a side effect of an apply in another root.
  lifecycle {
    ignore_changes = [launch_template]
  }
}

# account-service is published at this address, so the association has to survive a host rebuild —
# allow_reassociation moves the EIP rather than failing when a replacement instance takes over.
resource "aws_eip_association" "service_host" {
  count = var.enable_service_host ? 1 : 0

  instance_id         = aws_instance.service_host[0].id
  allocation_id       = data.aws_ssm_parameter.svc_host_eip_allocation_id[0].insecure_value
  allow_reassociation = true
}
