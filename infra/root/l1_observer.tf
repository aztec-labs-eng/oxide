# The L1 observer: a scheduled Lambda that publishes L1 protocol metrics and L2 chain checks. This root owns its
# substrate and alarms (modules/l1-observer) and its image repository. The infra/observer root deploys the Lambda and
# its schedule, and reads the handles below from <ssmRoot>/<env>/shared/l1-observer/.
resource "aws_ecr_repository" "l1_observer" {
  name                 = "oxide-l1-observer-${var.environment}"
  image_tag_mutability = "IMMUTABLE"

  encryption_configuration {
    encryption_type = "AES256"
  }
  image_scanning_configuration {
    scan_on_push = true
  }
}

module "l1_observer" {
  source              = "../modules/l1-observer"
  account_id          = local.expected_account_id
  deployment_env_name = var.environment
  ssm_prefix          = local.ssm_prefix
  kms_key_arn         = aws_kms_key.deployment_secrets.arn
  region              = local.aws_region
  vpc_id              = aws_vpc.shared.id
  l1_rpc_secret_arn   = aws_secretsmanager_secret.deployment["l1-metrics-rpc-url"].arn

  alarm_sns_topic_arn           = aws_sns_topic.alerts.arn
  deposit_subsidy_low_tokens    = 25
  withdrawal_subsidy_low_tokens = 5
  migration_subsidy_low_tokens  = 25
  fpc_funder_bounty_tokens      = 1
  fpc_funder_bounty_minutes     = 60
  token_symbols                 = try(local.env.l1ObserverTokenSymbols, [])
  escrow_drop_alarm_tokens      = 5000
  missing_alarm_minutes         = 20
  lambda_error_alarm_count      = 2
  aztec_node_api_key_secret_arn = aws_secretsmanager_secret.deployment["aztec-node-api-key"].arn
  check_failure_minutes         = 30
  check_failure_count           = 2
}

resource "aws_ssm_parameter" "l1_observer" {
  for_each = {
    "function-name" = {
      description = "Name of the scheduled L1 observer Lambda."
      value       = module.l1_observer.function_name
    }
    "execution-role-arn" = {
      description = "Execution role for the scheduled L1 observer Lambda."
      value       = module.l1_observer.execution_role_arn
    }
    "security-group-id" = {
      description = "Security group for the L1 observer Lambda ENIs."
      value       = module.l1_observer.security_group_id
    }
    "subnet-ids" = {
      description = "Private subnet IDs for the L1 observer Lambda, comma-separated."
      value       = join(",", local.network.service_subnet_ids)
    }
    "state-bucket" = {
      description = "S3 bucket that holds the SIPA sweep and tracked operation rows of the L1 observer."
      value       = module.l1_observer.state_bucket_name
    }
    "kms-key-arn" = {
      description = "KMS key that encrypts the L1 observer Lambda environment."
      value       = aws_kms_key.deployment_secrets.arn
    }
  }

  name        = "${local.ssm_prefix}/shared/l1-observer/${each.key}"
  description = each.value.description
  type        = "String"
  value       = each.value.value
}
