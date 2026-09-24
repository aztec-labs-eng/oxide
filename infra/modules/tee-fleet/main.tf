terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Shared substrate for the per-version TEE fleets. A fleet is an Auto Scaling group of Nitro hosts
# (one enclave per host) behind a per-version ALB + Fargate router, with a per-version registrar
# Lambda that registers each new enclave on L1/L2 before it receives traffic. This module owns the
# once-per-account pieces — everything IAM-shaped plus the deployment-env-wide network, container, and discovery
# substrate:
#
#   - the private subnet tier + one NAT gateway: hosts and the registrar Lambda run there with no
#     public address, so the ALB is the only way in from the internet,
#   - the baked host AMI (ami.tf): the whole host toolchain, so a booting host installs nothing,
#   - the EIF artifacts bucket (the deploy builds the EIF locally, hosts pull it at boot),
#   - the ECS cluster the per-version router services run on,
#   - the Cloud Map HTTP namespace fleet hosts register into (API discovery only, no VPC DNS),
#   - IAM: router task + execution roles, registrar Lambda role, and the fleet additions to the
#     existing TEE host role (S3 EIF pull, Cloud Map self-management, lifecycle-hook completion),
#   - security groups for the ALBs, the router tasks, and the registrar, plus the TEE host SG's only
#     ingress rules,
#   - the registrar L1 key secret slot,
#   - the L1 send-lock table (a DynamoDB lease per sender EOA; registrars serialize their
#     registration txs on it).
#
# It does NOT create any per-version resource. The per-version deploy (03-enclave-fleet) creates the
# launch template, ASG + lifecycle hooks, ALB/target group/listener, Cloud Map service, router ECS
# service, and registrar Lambda — and the version teardown deletes them.

# ---------- VPC + subnets ----------

data "aws_vpc" "default" {
  count   = var.vpc_id == "" ? 1 : 0
  default = true
}

locals {
  vpc_id = var.vpc_id != "" ? var.vpc_id : try(data.aws_vpc.default[0].id, "")
}

# Default-VPC public subnets, restricted to the private tier's AZs: the ALB and the router tasks
# (which get public IPs so their ECR pulls don't traverse the NAT) stay AZ-aligned with the hosts —
# a router in a hostless AZ pays cross-AZ transfer on every forwarded byte for no availability gain.
data "aws_subnets" "public" {
  filter {
    name   = "vpc-id"
    values = [local.vpc_id]
  }
  filter {
    name   = "default-for-az"
    values = ["true"]
  }
  filter {
    name   = "availability-zone"
    values = keys(var.private_subnets)
  }
}

# ---------- Private tier: subnets + one NAT gateway ----------
#
# TEE hosts hold no public address and admit no inbound traffic: the only way to reach an enclave is
# ALB -> router -> private IP. Their egress (ECR, S3, SSM, package mirrors) and the registrar
# Lambda's (L1 RPC, Aztec node, CRS) go out through a single NAT gateway. One gateway, not one per
# AZ: it is a per-deployment-env cost that must not scale with live versions, and an AZ-level outage on the
# fleet is a capacity event the ASG already handles by replacement.

data "aws_subnet" "nat_public" {
  filter {
    name   = "vpc-id"
    values = [local.vpc_id]
  }
  filter {
    name   = "default-for-az"
    values = ["true"]
  }
  filter {
    name   = "availability-zone"
    values = [keys(var.private_subnets)[0]]
  }
}

resource "aws_eip" "nat" {
  domain = "vpc"
  tags   = merge(var.tags, { Name = "oxide-tee-fleet-${var.deployment_env_name}-nat" })
}

resource "aws_nat_gateway" "fleet" {
  allocation_id = aws_eip.nat.id
  subnet_id     = data.aws_subnet.nat_public.id
  tags          = merge(var.tags, { Name = "oxide-tee-fleet-${var.deployment_env_name}" })
}

resource "aws_subnet" "private" {
  for_each = var.private_subnets

  vpc_id            = local.vpc_id
  availability_zone = each.key
  cidr_block        = each.value
  tags              = merge(var.tags, { Name = "oxide-tee-fleet-${var.deployment_env_name}-private-${each.key}" })
}

resource "aws_route_table" "private" {
  vpc_id = local.vpc_id
  tags   = merge(var.tags, { Name = "oxide-tee-fleet-${var.deployment_env_name}-private" })
}

resource "aws_route" "private_default" {
  route_table_id         = aws_route_table.private.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.fleet.id
}

resource "aws_route_table_association" "private" {
  for_each = aws_subnet.private

  subnet_id      = each.value.id
  route_table_id = aws_route_table.private.id
}

# Gateway endpoints cost nothing and keep the bulk of the private tier's traffic off the NAT's
# per-GB meter: every host boot pulls its EIF from S3, and ECR layer blobs are S3 objects too.
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = local.vpc_id
  service_name      = "com.amazonaws.${var.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
  tags              = merge(var.tags, { Name = "oxide-tee-fleet-${var.deployment_env_name}-s3" })
}

# ---------- EIF artifacts bucket ----------

# The deploy builds the EIF on the operator's box (nitro-cli build-enclave needs Docker, not Nitro
# hardware), measures PCR0 locally, and uploads the artifact here; every fleet host downloads the
# exact same bytes at boot. Content is reproducible from the repo, so no access logging.
module "eif_bucket" {
  source      = "../secure-bucket"
  name        = "oxide-tee-eif-${var.deployment_env_name}-${var.account_id}"
  kms_key_arn = var.kms_key_arn
}

# ---------- ECS cluster (router services) ----------

resource "aws_ecs_cluster" "fleet" {
  name = "oxide-tee-fleet-${var.deployment_env_name}"

  setting {
    name  = "containerInsights"
    value = var.container_insights ? "enabled" : "disabled"
  }
}

# ---------- Cloud Map namespace ----------

# HTTP namespace: instances are discovered via the DiscoverInstances API (the router), not VPC DNS.
# Each per-version deploy creates one service (`tee-<version>`) inside it; the registrar Lambda
# registers an instance only after its enclave is registered on L1 and consumed on L2, so presence +
# HEALTHY here means "safe to hand out to users".
resource "aws_service_discovery_http_namespace" "fleet" {
  name        = "oxide-tee-${var.deployment_env_name}"
  description = "TEE fleet discovery: teeAddress -> host, per version service."
}

# ---------- Security groups ----------

# Per-version ALBs share this SG. Both ports stay open because the per-version deploy selects HTTP
# or HTTPS from the DNS/certificate handles published for this deployment env.
resource "aws_security_group" "alb" {
  name        = "oxide-tee-fleet-alb-${var.deployment_env_name}"
  description = "Per-version TEE fleet ALBs"
  vpc_id      = local.vpc_id
  tags        = merge(var.tags, { Name = "oxide-tee-fleet-alb-${var.deployment_env_name}" })
}

resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  security_group_id = aws_security_group.alb.id
  description       = "Public HTTP. Forwards to the routers, or answers 403 where the version serves HTTPS."
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  security_group_id = aws_security_group.alb.id
  description       = "Public HTTPS to the routers, for versions with a certificate."
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "alb_all" {
  security_group_id = aws_security_group.alb.id
  description       = "ALB to router targets."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# Router Fargate tasks. Inbound only from the ALBs; outbound open (ECR pull, Cloud Map + CloudWatch
# APIs, and the fleet hosts' proxy port).
resource "aws_security_group" "router" {
  name        = "oxide-tee-router-${var.deployment_env_name}"
  description = "TEE fleet router tasks"
  vpc_id      = local.vpc_id
  tags        = merge(var.tags, { Name = "oxide-tee-router-${var.deployment_env_name}" })
}

resource "aws_vpc_security_group_ingress_rule" "router_from_alb" {
  security_group_id            = aws_security_group.router.id
  description                  = "Router HTTP from the fleet ALBs."
  ip_protocol                  = "tcp"
  from_port                    = var.router_port
  to_port                      = var.router_port
  referenced_security_group_id = aws_security_group.alb.id
}

resource "aws_vpc_security_group_egress_rule" "router_all" {
  security_group_id = aws_security_group.router.id
  description       = "ECR pull, AWS APIs, fleet host proxies."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# Registrar Lambda ENIs. Egress-only: it dials host proxies on private IPs and reaches L1/L2/CRS
# through the NAT.
resource "aws_security_group" "registrar" {
  name        = "oxide-tee-registrar-${var.deployment_env_name}"
  description = "TEE fleet registrar Lambda"
  vpc_id      = local.vpc_id
  tags        = merge(var.tags, { Name = "oxide-tee-registrar-${var.deployment_env_name}" })
}

resource "aws_vpc_security_group_egress_rule" "registrar_all" {
  security_group_id = aws_security_group.registrar.id
  description       = "Host proxies (private IPs), L1 RPC, Aztec node, CRS, AWS APIs."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# ---------- Fleet host security group ----------
#
# Fleet hosts get their own group rather than the shared tee-host one: that group is also worn by
# hand-launched and pre-fleet hosts which are reached directly on their public address, so locking it
# down would cut them off. This group admits exactly two sources and nothing else.

resource "aws_security_group" "host" {
  name        = "oxide-tee-fleet-host-${var.deployment_env_name}"
  description = "TEE fleet hosts: router + registrar ingress only."
  vpc_id      = local.vpc_id
  tags        = merge(var.tags, { Name = "oxide-tee-fleet-host-${var.deployment_env_name}" })
}

resource "aws_vpc_security_group_ingress_rule" "host_from_router" {
  security_group_id            = aws_security_group.host.id
  description                  = "Sealed RPC from the fleet routers. The only path to an enclave."
  ip_protocol                  = "tcp"
  from_port                    = var.host_proxy_port
  to_port                      = var.host_proxy_port
  referenced_security_group_id = aws_security_group.router.id
}

resource "aws_vpc_security_group_ingress_rule" "host_from_registrar" {
  security_group_id            = aws_security_group.host.id
  description                  = "Attestation fetch + /live probe from the registrar Lambda."
  ip_protocol                  = "tcp"
  from_port                    = var.host_proxy_port
  to_port                      = var.host_proxy_port
  referenced_security_group_id = aws_security_group.registrar.id
}

resource "aws_vpc_security_group_egress_rule" "host_all" {
  security_group_id = aws_security_group.host.id
  # Rule descriptions accept only [a-zA-Z0-9. _-:/()#,@[]+=&;{}!$*] — no em dashes, no apostrophes.
  description = "EIF from S3, ECR, SSM, package mirrors: all via the NAT."
  ip_protocol = "-1"
  cidr_ipv4   = "0.0.0.0/0"
}

# ---------- Router task + execution roles ----------

data "aws_iam_policy_document" "ecs_tasks_trust" {
  statement {
    sid     = "EcsTasksAssumeThisRole"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "router_task" {
  name               = "oxide-tee-router-${var.deployment_env_name}"
  description        = "TEE fleet router task role: Cloud Map discovery + fleet-load metric."
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

data "aws_iam_policy_document" "router_task" {
  statement {
    sid       = "DiscoverFleet"
    actions   = ["servicediscovery:DiscoverInstances"]
    resources = ["*"]
  }
  statement {
    sid       = "MeterIpBudget"
    actions   = ["dynamodb:UpdateItem"]
    resources = [aws_dynamodb_table.ip_budget.arn]
  }
  statement {
    sid       = "ReadIpBudgetKnob"
    actions   = ["ssm:GetParameter"]
    resources = [aws_ssm_parameter.ip_budget_mb.arn]
  }
}

resource "aws_iam_role_policy" "router_task" {
  name   = "router"
  role   = aws_iam_role.router_task.id
  policy = data.aws_iam_policy_document.router_task.json
}

resource "aws_iam_role" "router_execution" {
  name               = "oxide-tee-router-exec-${var.deployment_env_name}"
  description        = "TEE fleet router execution role: ECR pull + awslogs."
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

resource "aws_iam_role_policy_attachment" "router_execution_managed" {
  role       = aws_iam_role.router_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# awslogs-create-group on the task definition lets the first task create its version's log group,
# so the deploy needs no logs permissions of its own.
data "aws_iam_policy_document" "router_execution_logs" {
  statement {
    sid       = "CreateRouterLogGroups"
    actions   = ["logs:CreateLogGroup"]
    resources = ["arn:aws:logs:${var.region}:${var.account_id}:log-group:/oxide/*"]
  }
}

resource "aws_iam_role_policy" "router_execution_logs" {
  name   = "create-log-groups"
  role   = aws_iam_role.router_execution.id
  policy = data.aws_iam_policy_document.router_execution_logs.json
}

# ---------- Registrar Lambda role ----------

data "aws_iam_policy_document" "lambda_trust" {
  statement {
    sid     = "LambdaAssumesThisRole"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "registrar" {
  name               = "oxide-tee-registrar-${var.deployment_env_name}"
  description        = "Per-version registrar Lambdas: register new fleet enclaves on L1/L2, then admit them to Cloud Map and release their launch hook."
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

# VPCAccess supersedes BasicExecution (same logs grants) and adds the ENI management Lambda performs
# with this role to attach the function to the private subnets.
resource "aws_iam_role_policy_attachment" "registrar_vpc_access" {
  role       = aws_iam_role.registrar.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

data "aws_iam_policy_document" "registrar" {
  # The registrar signs with its dedicated gas-only slot (registration is permissionless once the
  # PCR0 is allow-listed), so its role must not be able to fetch keys that authorize more: the
  # deployer key is excluded by the secrets allow-list, the relayer key by an explicit deny.
  # GetParametersByPath is deliberately absent — nothing uses it, and without it the deny below
  # cannot be sidestepped by a recursive path read.
  statement {
    sid = "ReadEnvConfig"
    actions = [
      "ssm:GetParameter",
      "ssm:GetParameters",
    ]
    resources = ["arn:aws:ssm:${var.region}:${var.account_id}:parameter/oxide/${var.deployment_env_name}/*"]
  }
  statement {
    sid       = "DenyRelayerKey"
    effect    = "Deny"
    actions   = ["ssm:GetParameter", "ssm:GetParameters"]
    resources = ["arn:aws:ssm:${var.region}:${var.account_id}:parameter/oxide/${var.deployment_env_name}/versions/*/relayer-key"]
  }
  statement {
    sid     = "ReadEnvSecrets"
    actions = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = [
      "arn:aws:secretsmanager:${var.region}:${var.account_id}:secret:oxide/${var.deployment_env_name}/tee-registrar-key-*",
      "arn:aws:secretsmanager:${var.region}:${var.account_id}:secret:oxide/${var.deployment_env_name}/l1-rpc-url-*",
      "arn:aws:secretsmanager:${var.region}:${var.account_id}:secret:oxide/${var.deployment_env_name}/aztec-node-api-key-*",
    ]
  }
  statement {
    sid       = "DecryptEnvConfig"
    actions   = ["kms:Decrypt"]
    resources = [var.kms_key_arn]
  }
  statement {
    sid       = "ResolveInstance"
    actions   = ["ec2:DescribeInstances"]
    resources = ["*"]
  }
  statement {
    sid = "ReleaseLaunchHook"
    actions = [
      "autoscaling:CompleteLifecycleAction",
      "autoscaling:RecordLifecycleActionHeartbeat",
      "autoscaling:DescribeAutoScalingGroups",
    ]
    resources = ["*"]
    condition {
      test     = "StringLike"
      variable = "autoscaling:ResourceTag/oxide:tier"
      values   = ["tee-host"]
    }
  }
  statement {
    sid = "AdmitToCloudMap"
    actions = [
      "servicediscovery:RegisterInstance",
      "servicediscovery:DeregisterInstance",
      "servicediscovery:UpdateInstanceCustomHealthStatus",
      "servicediscovery:GetInstance",
      "servicediscovery:ListInstances",
      "servicediscovery:GetOperation",
      "servicediscovery:DiscoverInstances",
    ]
    resources = ["*"]
  }
  # Cloud Map manages instance health-check lifecycle with the caller's credentials and requires
  # these even for custom-health services in HTTP namespaces — RegisterInstance fails AccessDenied
  # on route53:CreateHealthCheck without them.
  statement {
    sid = "CloudMapRoute53HealthChecks"
    actions = [
      "route53:CreateHealthCheck",
      "route53:GetHealthCheck",
      "route53:UpdateHealthCheck",
      "route53:DeleteHealthCheck",
    ]
    resources = ["*"]
  }
  statement {
    sid       = "L1SendLock"
    actions   = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
    resources = [aws_dynamodb_table.l1_lock.arn]
  }
}

resource "aws_iam_role_policy" "registrar" {
  name   = "registrar"
  role   = aws_iam_role.registrar.id
  policy = data.aws_iam_policy_document.registrar.json
}

# ---------- Host log group ----------

# Host journals + user-data boot logs. Hosts are replaced on every failure, so this is the only
# record that outlives an instance — an ABANDONed boot is diagnosed from its `boot` stream here.
resource "aws_cloudwatch_log_group" "tee_host" {
  name              = "/oxide/${var.deployment_env_name}/tee-host"
  retention_in_days = 30
  tags              = var.tags
}

# ---------- Router log group ----------

# Every version's router task writes here through the awslogs driver, which creates the group with no retention.
# Declaring it here sets the retention. The bootstrap root adopts an existing group with an import block.
resource "aws_cloudwatch_log_group" "tee_router" {
  name              = "/oxide/${var.deployment_env_name}/tee-router"
  retention_in_days = 30
  tags              = var.tags
}

# ---------- TEE host role additions ----------

# The tee-host-role role carries only SSM + ECR-read managed policies. Fleet hosts additionally pull
# the EIF from S3 at boot, and their drain/probe agents manage their own Cloud Map record and
# lifecycle state.
data "aws_iam_policy_document" "host_fleet" {
  statement {
    sid       = "PullEif"
    actions   = ["s3:GetObject"]
    resources = ["${module.eif_bucket.arn}/*"]
  }
  statement {
    sid       = "DecryptEif"
    actions   = ["kms:Decrypt"]
    resources = [var.kms_key_arn]
  }
  statement {
    sid = "ManageOwnCloudMapRecord"
    actions = [
      "servicediscovery:RegisterInstance",
      "servicediscovery:DeregisterInstance",
      "servicediscovery:UpdateInstanceCustomHealthStatus",
      "servicediscovery:GetInstance",
      "servicediscovery:GetOperation",
    ]
    resources = ["*"]
  }
  # Same Cloud Map quirk as the registrar's CloudMapRoute53HealthChecks statement: the drain agent's
  # re-register/deregister calls fail without caller-side Route 53 health-check permissions.
  statement {
    sid = "CloudMapRoute53HealthChecks"
    actions = [
      "route53:CreateHealthCheck",
      "route53:GetHealthCheck",
      "route53:UpdateHealthCheck",
      "route53:DeleteHealthCheck",
    ]
    resources = ["*"]
  }
  statement {
    sid = "ManageOwnLifecycle"
    actions = [
      "autoscaling:CompleteLifecycleAction",
      "autoscaling:RecordLifecycleActionHeartbeat",
      "autoscaling:SetInstanceHealth",
    ]
    resources = ["*"]
    condition {
      test     = "StringLike"
      variable = "autoscaling:ResourceTag/oxide:tier"
      values   = ["tee-host"]
    }
  }
  # TF owns the log group; hosts only write streams into it.
  statement {
    sid     = "ShipHostLogs"
    actions = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
    resources = [
      aws_cloudwatch_log_group.tee_host.arn,
      "${aws_cloudwatch_log_group.tee_host.arn}:*",
    ]
  }
}

resource "aws_iam_role_policy" "host_fleet" {
  name   = "fleet"
  role   = var.host_role_name
  policy = data.aws_iam_policy_document.host_fleet.json
}

# ---------- L1 send-lock table ----------

# Lease table serializing L1 sends per sender EOA (items keyed by address). Every version's
# registrar Lambda signs with the shared per-deployment-env key and holds its lease while registering.
resource "aws_dynamodb_table" "l1_lock" {
  name         = "oxide-l1-lock-${var.deployment_env_name}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockId"

  attribute {
    name = "LockId"
    type = "S"
  }

  tags = var.tags
}

# ---------- Per-IP ingress byte budget ----------

# Per-IP ingress meters for the fleet routers: one item per (client IP, window), TTL-expired. The
# budget ceiling lives in the SSM knob below, not here.
resource "aws_dynamodb_table" "ip_budget" {
  name         = "oxide-tee-ip-budget-${var.deployment_env_name}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "IpWindow"

  attribute {
    name = "IpWindow"
    type = "S"
  }

  ttl {
    attribute_name = "ExpiresAt"
    enabled        = true
  }

  tags = var.tags
}

# MB of ingress one client IP may spend per window; routers re-read it each minute, so
# `put-parameter --overwrite` retunes a live fleet. Terraform seeds the value once, never reverts it.
resource "aws_ssm_parameter" "ip_budget_mb" {
  name        = "/oxide/${var.deployment_env_name}/shared/fleet/ip-budget-mb"
  description = "Per-client-IP TEE ingress budget in MB per window (default window: one hour). Hand-tunable; applies within a minute."
  type        = "String"
  value       = "2048"
  tags        = var.tags

  lifecycle {
    ignore_changes = [value]
  }
}

# ---------- Fleet ALB WAF (managed geo-block) ----------

# Associated to each version's ALB by the per-version deploy.
resource "aws_wafv2_web_acl" "tee_fleet" {
  name  = "oxide-tee-fleet-${var.deployment_env_name}"
  scope = "REGIONAL"

  default_action {
    allow {}
  }

  dynamic "rule" {
    for_each = length(var.geo_blocked_countries) > 0 ? [1] : []
    content {
      name     = "geo-block"
      priority = 1
      action {
        block {}
      }
      statement {
        geo_match_statement {
          country_codes = var.geo_blocked_countries
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "oxide-tee-fleet-geo-block-${var.deployment_env_name}"
        sampled_requests_enabled   = true
      }
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "oxide-tee-fleet-webacl-${var.deployment_env_name}"
    sampled_requests_enabled   = true
  }

  tags = var.tags
}

# ---------- Alarm topic + registrar balance alarm ----------

# All fleet alarms publish here: this one, and the per-version set the deploy creates (03/04-register)
# and teardown deletes.
resource "aws_sns_topic" "fleet_alarms" {
  name = "oxide-tee-fleet-alarms-${var.deployment_env_name}"
  tags = var.tags
}

# The registrar key is shared by every version's registrar, so this gauge is deployment-env-level
# (modules/otel-collector declares its version-free dimension set); the per-version fee-juice alarm
# lives with the version. The balance only moves when a registrar spends, so datapoints are sparse:
# ignore missing data and alarm on the latest reading.
resource "aws_cloudwatch_metric_alarm" "registrar_eth_low" {
  alarm_name        = "oxide-tee-registrar-eth-low-${var.deployment_env_name}"
  alarm_description = "Registrar key ETH below the funding threshold; registrations will start failing out-of-gas."
  namespace         = "Oxide"
  metric_name       = "oxide.tee_registrar.eth_balance"
  dimensions = {
    "service.name"                = "oxide-tee-registrar"
    "deployment.environment.name" = var.deployment_env_name
  }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = var.registrar_eth_low_threshold
  treat_missing_data  = "ignore"
  alarm_actions       = [aws_sns_topic.fleet_alarms.arn]
  ok_actions          = [aws_sns_topic.fleet_alarms.arn]
  tags                = var.tags
}

# ---------- Registrar L1 key secret slot ----------

module "registrar_key" {
  source      = "../secrets"
  name        = "oxide/${var.deployment_env_name}/tee-registrar-key"
  description = "TEE fleet registrar EOA private key. 32-byte hex. Funded for registration gas only; registration is permissionless so it holds no other authority. Populated out-of-band via `aws secretsmanager put-secret-value`."
  kms_key_arn = var.kms_key_arn

  allowed_reader_arns = [var.deploy_role_arn, aws_iam_role.registrar.arn]
}
