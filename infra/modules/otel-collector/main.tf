terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# The env's private OpenTelemetry collector: one Fargate task that receives OTLP/HTTP metrics from Oxide
# services and forwards them to CloudWatch and, per env, the global Aztec collector. The collector owns transport and
# backend policy so services never hold metric-write permissions or import a backend SDK; they export to
# the endpoint published in SSM (see the bootstrap's shared_config) with @oxide/telemetry.
#
# Design choices, in brief:
#   - upstream Contrib image pinned by digest; the config is Terraform-rendered into an OTEL_CONFIG env
#     var (--config=env:OTEL_CONFIG), so config changes are plain Terraform diffs and no image is built,
#   - no load balancer: a Cloud Map private DNS namespace gives producers a stable name, OTLP exporter
#     retries absorb the brief DNS gap on task replacement, and one task needs no target failover,
#   - the collector inserts deployment.environment.name when a producer omits it, and it bounds CloudWatch
#     dimensions to service.name / deployment.environment.name / service.version (see config.yaml.tftpl),
#   - self-observability is one heartbeat metric (otelcol_process_uptime) in Oxide/Collector, watched by
#     a missing-data alarm — a dead task, broken exporter, or delivery failure all stop the heartbeat.

locals {
  name             = "oxide-otel-collector-${var.env_name}"
  namespace_name   = "oxide-otel-${var.env_name}.internal"
  dns_name         = "collector.${local.namespace_name}"
  heartbeat_metric = "otelcol_process_uptime" # verified against the pinned image's :8888 endpoint

  log_group_name              = "/oxide/${var.env_name}/otel-collector"
  emf_log_group_name          = "/oxide/${var.env_name}/otel-collector/emf"
  emf_internal_log_group_name = "/oxide/${var.env_name}/otel-collector/emf-internal"

  # Global forwarding is opt-in per env. When off, nothing global is rendered or granted, so a missing
  # token parameter cannot stop the task and take the CloudWatch path down with it.
  global_enabled = var.global_otel_endpoint != null
  # The operator creates this SecureString outside Terraform. ECS reads it at task startup.
  global_otel_api_key_parameter_name = "/oxide/${var.env_name}/secrets/global-otel-api-key"
  global_otel_api_key_parameter_arn  = "arn:aws:ssm:${var.region}:${var.account_id}:parameter${local.global_otel_api_key_parameter_name}"

  collector_config = templatefile("${path.module}/config.yaml.tftpl", {
    env_name               = var.env_name
    account_id             = var.account_id
    region                 = var.region
    otlp_port              = var.otlp_port
    heartbeat_metric       = local.heartbeat_metric
    emf_log_group          = local.emf_log_group_name
    emf_internal_log_group = local.emf_internal_log_group_name
    global_enabled         = local.global_enabled
    global_otel_endpoint   = var.global_otel_endpoint
  })
}

# ---------- ECS cluster ----------

# Dedicated cluster: a Fargate cluster is one free resource, and it keeps the collector out of the fleet
# cluster whose services the imperative per-version deploy manages. Container Insights stays off — the
# heartbeat alarm covers liveness, and per-task CPU/memory metrics are not worth their custom-metric cost
# for a single small task.
resource "aws_ecs_cluster" "collector" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = "disabled"
  }
}

# ---------- Cloud Map private DNS ----------

# Private DNS namespace, not the fleet's HTTP namespace: the fleet namespace is API-discovery only
# (DiscoverInstances), and producers here need a plain resolvable hostname for their OTLP exporter.
resource "aws_service_discovery_private_dns_namespace" "collector" {
  name        = local.namespace_name
  description = "Oxide OTel collector discovery. Producers send OTLP/HTTP to ${local.dns_name}."
  vpc         = var.vpc_id
}

resource "aws_service_discovery_service" "collector" {
  name = "collector"

  dns_config {
    namespace_id = aws_service_discovery_private_dns_namespace.collector.id
    dns_records {
      ttl  = 10
      type = "A"
    }
    routing_policy = "MULTIVALUE"
  }

  # No health check: an empty health_check_custom_config does not persist on AWS (provider >= 6 deprecates
  # its only argument), so it forces replacement on every plan; ECS register/deregister keeps the record
  # accurate, and the distroless upstream image carries no shell or curl for a container probe anyway.
}

# Peered VPCs resolve the namespace only once its private hosted zone is associated with them; the
# peering connection and routes are assumed to exist (the bootstrap creates them).
resource "aws_route53_zone_association" "peer" {
  for_each = var.peer_vpcs

  zone_id = aws_service_discovery_private_dns_namespace.collector.hosted_zone
  vpc_id  = each.value.vpc_id
}

# ---------- Security group ----------

# Ingress is the producer allowlist: OTLP from the named producer security groups and the peered VPCs'
# CIDRs, nothing else. Egress stays open for the Docker Hub image pull and the CloudWatch Logs API,
# and the global HTTPS OTLP endpoint, via the subnets' NAT.
resource "aws_security_group" "collector" {
  name        = local.name
  description = "Oxide OTel collector task"
  vpc_id      = var.vpc_id
  tags        = merge(var.tags, { Name = local.name })
}

resource "aws_vpc_security_group_ingress_rule" "otlp_from_producer" {
  for_each = var.producer_security_group_ids

  security_group_id            = aws_security_group.collector.id
  description                  = "OTLP/HTTP from ${each.key}."
  ip_protocol                  = "tcp"
  from_port                    = var.otlp_port
  to_port                      = var.otlp_port
  referenced_security_group_id = each.value
}

resource "aws_vpc_security_group_ingress_rule" "otlp_from_peer" {
  for_each = var.peer_vpcs

  security_group_id = aws_security_group.collector.id
  description       = "OTLP/HTTP from the peered ${each.key} VPC."
  ip_protocol       = "tcp"
  from_port         = var.otlp_port
  to_port           = var.otlp_port
  cidr_ipv4         = each.value.cidr_block
}

resource "aws_vpc_security_group_egress_rule" "collector_all" {
  security_group_id = aws_security_group.collector.id
  description       = "Image pull, CloudWatch Logs, SSM, and global OTLP HTTPS, via the NAT."
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# ---------- Log groups ----------

# All three groups are pre-created here so the roles below need no create-group permission and every
# write action stays scoped to exact group ARNs.

# Collector process logs (awslogs driver).
resource "aws_cloudwatch_log_group" "collector" {
  name              = local.log_group_name
  retention_in_days = 30
  tags              = var.tags
}

# EMF documents the awsemf exporter writes; CloudWatch extracts the metrics from them. The documents
# have no value once extracted, so retention is short.
resource "aws_cloudwatch_log_group" "emf" {
  name              = local.emf_log_group_name
  retention_in_days = 14
  tags              = var.tags
}

resource "aws_cloudwatch_log_group" "emf_internal" {
  name              = local.emf_internal_log_group_name
  retention_in_days = 14
  tags              = var.tags
}

# ---------- Task + execution roles ----------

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

# The only metric-write identity in the account: awsemf writes EMF through CloudWatch Logs, so the role
# needs log-stream writes on the pre-created EMF groups and no cloudwatch:PutMetricData at all.
resource "aws_iam_role" "task" {
  name               = local.name
  description        = "Oxide OTel collector task role: EMF log writes only."
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

data "aws_iam_policy_document" "task" {
  statement {
    sid     = "WriteEmfDocuments"
    actions = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
    resources = [
      aws_cloudwatch_log_group.emf.arn,
      "${aws_cloudwatch_log_group.emf.arn}:*",
      aws_cloudwatch_log_group.emf_internal.arn,
      "${aws_cloudwatch_log_group.emf_internal.arn}:*",
    ]
  }
}

resource "aws_iam_role_policy" "task" {
  name   = "emf-writes"
  role   = aws_iam_role.task.id
  policy = data.aws_iam_policy_document.task.json
}

# The image comes from Docker Hub, so unlike the other execution roles this one needs no ECR grants —
# awslogs writes and access to the one SSM parameter used for global OTLP authentication.
resource "aws_iam_role" "execution" {
  name               = "oxide-otel-collector-exec-${var.env_name}"
  description        = "Oxide OTel collector execution role: awslogs and global OTLP token from SSM."
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

data "aws_iam_policy_document" "execution" {
  dynamic "statement" {
    for_each = local.global_enabled ? [1] : []
    content {
      sid       = "ReadGlobalOtelApiKey"
      actions   = ["ssm:GetParameters"]
      resources = [local.global_otel_api_key_parameter_arn]
    }
  }

  dynamic "statement" {
    for_each = local.global_enabled && var.global_otel_api_key_kms_key_arn != null ? [var.global_otel_api_key_kms_key_arn] : []
    content {
      sid       = "DecryptGlobalOtelApiKey"
      actions   = ["kms:Decrypt"]
      resources = [statement.value]
      condition {
        test     = "StringEquals"
        variable = "kms:ViaService"
        values   = ["ssm.${var.region}.amazonaws.com"]
      }
      condition {
        test     = "StringEquals"
        variable = "kms:EncryptionContext:PARAMETER_ARN"
        values   = [local.global_otel_api_key_parameter_arn]
      }
    }
  }

  statement {
    sid     = "ShipCollectorLogs"
    actions = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [
      aws_cloudwatch_log_group.collector.arn,
      "${aws_cloudwatch_log_group.collector.arn}:*",
    ]
  }
}

resource "aws_iam_role_policy" "execution" {
  name   = "awslogs"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution.json
}

# ---------- Task definition + service ----------

resource "aws_ecs_task_definition" "collector" {
  family                   = local.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  task_role_arn            = aws_iam_role.task.arn
  execution_role_arn       = aws_iam_role.execution.arn

  container_definitions = jsonencode([
    {
      name      = "collector"
      image     = var.collector_image
      essential = true
      command   = ["--config=env:OTEL_CONFIG"]
      environment = [
        { name = "OTEL_CONFIG", value = local.collector_config },
      ]
      secrets = local.global_enabled ? [
        { name = "GLOBAL_OTEL_API_KEY", valueFrom = local.global_otel_api_key_parameter_arn },
      ] : []
      portMappings = [
        { containerPort = var.otlp_port, protocol = "tcp" },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.collector.name
          awslogs-region        = var.region
          awslogs-stream-prefix = "collector"
        }
      }
    },
  ])
}

resource "aws_ecs_service" "collector" {
  depends_on = [aws_iam_role_policy.execution, aws_iam_role_policy.task]

  name            = local.name
  cluster         = aws_ecs_cluster.collector.id
  task_definition = aws_ecs_task_definition.collector.arn
  desired_count   = var.desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [aws_security_group.collector.id]
    assign_public_ip = false
  }

  service_registries {
    registry_arn = aws_service_discovery_service.collector.arn
  }
}

# ---------- Missing-heartbeat alarm ----------

# One alarm, on the end-to-end signal: the heartbeat traverses receiver -> pipeline -> awsemf ->
# CloudWatch every minute, so a dead task, a broken exporter, bad credentials, and delivery failure all
# stop it. treat_missing_data = breaching is the point — a dead pipeline must never read as healthy
# silence. The threshold comparison itself can never fire on real data (uptime is never negative).
resource "aws_cloudwatch_metric_alarm" "heartbeat_missing" {
  alarm_name          = "oxide-otel-collector-heartbeat-${var.env_name}"
  alarm_description   = "No heartbeat from the OTel collector: the metrics pipeline to CloudWatch is down. Service metrics are lost, not queued."
  namespace           = "Oxide/Collector"
  metric_name         = local.heartbeat_metric
  dimensions          = { "deployment.environment.name" = var.env_name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = var.heartbeat_missing_minutes
  datapoints_to_alarm = var.heartbeat_missing_minutes
  comparison_operator = "LessThanThreshold"
  threshold           = 0
  treat_missing_data  = "breaching"
  alarm_actions       = [var.alarm_sns_topic_arn]
  ok_actions          = [var.alarm_sns_topic_arn]
  tags                = var.tags
}
