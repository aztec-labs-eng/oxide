provider "aws" {
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { "oxide:deployment-env" = var.deployment_env, Environment = var.deployment_env }
  }
}

variable "account_id" { type = string }
variable "deployment_env" { type = string }
variable "region" { type = string }
variable "ssm_root" {
  description = "SSM root of the environment, from environments/profiles/<env>.json."
  type        = string
}
variable "manifest_url" {
  description = "Public deployment manifest, https://<domain>/v<major>/<env>/releases.json."
  type        = string
}
variable "image" {
  description = "Probes image as a digest reference (<repository uri>@sha256:<digest>)."
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.image))
    error_message = "image must be a digest reference: <repository uri>@sha256:<64 hex>."
  }
}
variable "refund_label" {
  description = "Manifest label whose portals the refund dry run checks."
  type        = string
  default     = "v5"
}
variable "claim_fpc_probes" {
  description = "Settings of the ClaimFPC-sponsored probes. Null (the default) does not deploy them. app_label is the manifest app label that they use. deploy_probes.sh reads it from claimFpcProbes in the environment profile."
  type = object({
    app_label = string
    # Fee-token base units that each self_sipa_deposit run bridges, above the sweep tip and the beneficiary fee.
    self_sipa_bridged_amount = optional(string, "1")
  })
  default = null
}

locals {
  prefix  = "${var.ssm_root}/${var.deployment_env}"
  name    = "oxide-probes-${var.deployment_env}"
  network = nonsensitive(jsondecode(data.aws_ssm_parameter.network.value))
  otel    = zipmap(data.aws_ssm_parameters_by_path.otel.names, nonsensitive(data.aws_ssm_parameters_by_path.otel.values))

  app_environment = {
    OXIDE_PROBE_LABEL                   = try(var.claim_fpc_probes.app_label, null)
    OXIDE_PROBE_DEPLOY_PARAMETER_PREFIX = "${local.prefix}/deploy"
  }
  app_secrets = {
    L1_RPC_URL          = data.aws_secretsmanager_secret.shared["l1-metrics-rpc-url"].arn
    AZTEC_NODE_API_KEY  = data.aws_secretsmanager_secret.shared["aztec-node-api-key"].arn
    OXIDE_PROBE_ACCOUNT = one(aws_secretsmanager_secret.probe_account[*].arn)
  }

  # Each probe runs as one scheduled Fargate task. The task fails the run when it passes timeout_seconds, and the
  # missing-data alarm fires when no run reports for missing_hours. The failure alarm fires after failed_runs failed
  # runs in a row, with one run in each failure_period seconds.
  always_probes = {
    refund_dry_run = {
      schedule        = "rate(6 hours)"
      cpu             = 4096
      memory          = 16384
      timeout_seconds = 3600
      missing_hours   = 13
      failure_period  = 3600
      failed_runs     = 1
      environment = {
        OXIDE_PROBE_REFUND_LABEL            = var.refund_label
        OXIDE_PROBE_DEPLOY_PARAMETER_PREFIX = "${local.prefix}/deploy"
      }
      secrets = {
        L1_RPC_URL                 = data.aws_secretsmanager_secret.shared["l1-metrics-rpc-url"].arn
        AZTEC_NODE_API_KEY         = data.aws_secretsmanager_secret.shared["aztec-node-api-key"].arn
        OXIDE_PROBE_REFUND_ACCOUNT = aws_secretsmanager_secret.refund_account.arn
      }
    }
  }
  probes = merge(local.always_probes, { for name, probe in local.claim_fpc_probes : name => probe if var.claim_fpc_probes != null })

  # The probes that need a ClaimFPC. They only skip until this repository has a ClaimFPC artifact for its Aztec release.
  claim_fpc_probes = {
    # Each run sends the sweep tip, the beneficiary fee and self_sipa_bridged_amount of the fee token.
    self_sipa_deposit = {
      schedule        = "rate(1 hour)"
      cpu             = 4096
      memory          = 8192
      timeout_seconds = 2700
      missing_hours   = 3
      failure_period  = 3600
      failed_runs     = 1
      environment = merge(local.app_environment, {
        OXIDE_PROBE_SIPA_BRIDGED_AMOUNT = try(var.claim_fpc_probes.self_sipa_bridged_amount, null)
      })
      secrets = merge(local.app_secrets, { OXIDE_PROBE_L1_FUNDER_KEY = one(aws_secretsmanager_secret.l1_funder_key[*].arn) })
    }
    # The interval is longer than the timeout and the task start, so that two runs do not overlap.
    sponsored_tx = {
      schedule        = "rate(20 minutes)"
      cpu             = 4096
      memory          = 8192
      timeout_seconds = 900
      missing_hours   = 1
      failure_period  = 1200
      failed_runs     = 2
      environment     = local.app_environment
      secrets         = local.app_secrets
    }
  }
}

data "aws_ssm_parameter" "network" {
  name = "${local.prefix}/shared/network"
}

data "aws_ssm_parameters_by_path" "otel" {
  path = "${local.prefix}/shared/otel"
}

data "aws_ssm_parameter" "alerts_topic" {
  name = "${local.prefix}/deploy/ALERTS_TOPIC_ARN"
}

data "aws_kms_alias" "deployment_secrets" {
  name = "alias/oxide-${var.deployment_env}-deployment-secrets"
}

data "aws_secretsmanager_secret" "shared" {
  for_each = toset(["l1-metrics-rpc-url", "aztec-node-api-key"])
  name     = "oxide/${var.deployment_env}/shared/${each.key}"
}

# Ops write the value when they create the probe account. A task cannot start while the secret has no value.
resource "aws_secretsmanager_secret" "refund_account" {
  name                    = "oxide/${var.deployment_env}/probes/refund-dry-run-account"
  description             = "Probe account and seeded deposits of the refund dry run."
  kms_key_id              = data.aws_kms_alias.deployment_secrets.target_key_arn
  recovery_window_in_days = 30
}

# The JSON { secret, salt } of a passkey test account with a ClaimFPC subscription on the app label.
resource "aws_secretsmanager_secret" "probe_account" {
  count                   = var.claim_fpc_probes == null ? 0 : 1
  name                    = "oxide/${var.deployment_env}/probes/account"
  description             = "Probe account of the ClaimFPC-sponsored probes."
  kms_key_id              = data.aws_kms_alias.deployment_secrets.target_key_arn
  recovery_window_in_days = 30
}

# The hex private key of an L1 account that holds the fee token and ETH for gas. It is also the SIPA recovery account.
resource "aws_secretsmanager_secret" "l1_funder_key" {
  count                   = var.claim_fpc_probes == null ? 0 : 1
  name                    = "oxide/${var.deployment_env}/probes/l1-funder-key"
  description             = "L1 key that funds the self_sipa_deposit probe."
  kms_key_id              = data.aws_kms_alias.deployment_secrets.target_key_arn
  recovery_window_in_days = 30
}

resource "aws_ecs_cluster" "probes" {
  name = local.name
}

resource "aws_cloudwatch_log_group" "probes" {
  name              = "/oxide/probes/${var.deployment_env}"
  retention_in_days = 30
}

resource "aws_cloudwatch_log_subscription_filter" "probes" {
  count           = lookup(local.otel, "${local.prefix}/shared/otel/log-forwarder-arn", null) == null ? 0 : 1
  name            = "oxide-log-forwarder"
  log_group_name  = aws_cloudwatch_log_group.probes.name
  filter_pattern  = ""
  destination_arn = local.otel["${local.prefix}/shared/otel/log-forwarder-arn"]
}

resource "aws_security_group" "probes" {
  name        = local.name
  description = "Oxide probe task egress."
  vpc_id      = local.network.vpc_id
}

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.probes.id
  description       = "L1 RPC, Aztec node, TEE fleet, manifest, AWS APIs, and OpenTelemetry collector."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_ecs_task_definition" "probe" {
  for_each                 = local.probes
  family                   = "${local.name}-${replace(each.key, "_", "-")}"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = each.value.cpu
  memory                   = each.value.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  container_definitions = jsonencode([{
    name      = "probe"
    image     = var.image
    essential = true
    command   = [each.key]
    environment = [for name, value in merge(each.value.environment, {
      OXIDE_DEPLOYMENT_ENV_MANIFEST_URL   = var.manifest_url
      OXIDE_PROBE_TIMEOUT_SECONDS         = tostring(each.value.timeout_seconds)
      OXIDE_PROBES_VERSION                = substr(split("@sha256:", var.image)[1], 0, 12)
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = local.otel["${local.prefix}/shared/otel/collector-endpoint"]
      AWS_REGION                          = var.region
      LOG_JSON                            = "1"
    }) : { name = name, value = value }]
    secrets = [for name, arn in each.value.secrets : { name = name, valueFrom = arn }]
    logConfiguration = {
      logDriver = "awslogs"
      options = { "awslogs-group" = aws_cloudwatch_log_group.probes.name,
      "awslogs-region" = var.region, "awslogs-stream-prefix" = each.key }
    }
  }])
}

resource "aws_cloudwatch_event_rule" "probe" {
  for_each            = local.probes
  name                = "${local.name}-${replace(each.key, "_", "-")}"
  schedule_expression = each.value.schedule
}

resource "aws_cloudwatch_event_target" "probe" {
  for_each  = local.probes
  rule      = aws_cloudwatch_event_rule.probe[each.key].name
  target_id = "probe"
  arn       = aws_ecs_cluster.probes.arn
  role_arn  = aws_iam_role.events.arn

  ecs_target {
    task_definition_arn = aws_ecs_task_definition.probe[each.key].arn
    launch_type         = "FARGATE"
    network_configuration {
      subnets          = local.network.service_subnet_ids
      security_groups  = [aws_security_group.probes.id]
      assign_public_ip = false
    }
  }
}
