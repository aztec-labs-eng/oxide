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
#     a missing-data alarm — a dead task, broken exporter, or delivery failure all stop the heartbeat,
#   - with global forwarding on, a non-essential YACE container polls CloudWatch for the AWS-native
#     metrics of this env's tagged resources; the collector scrapes it and sends them only to the global
#     collector, so Grafana needs no AWS access and nothing is written back to CloudWatch.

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
  global_otel_api_key_parameter_name = "${var.ssm_prefix}/secrets/global-otel-api-key"
  global_otel_api_key_parameter_arn  = "arn:aws:ssm:${var.region}:${var.account_id}:parameter${local.global_otel_api_key_parameter_name}"

  # AWS-native CloudWatch metrics have one destination, the global collector, so the AWS metrics exporter
  # (YACE), its read grant and the metrics/aws pipeline exist only when global forwarding is on. YACE
  # serves on localhost only; the collector scrapes it inside the task.
  aws_metrics_port = 5000
  # CloudWatch publishes most AWS metrics within two minutes. YACE reads only periods that ended at least
  # this long ago, so a sum is not cut short by data that has not arrived yet.
  aws_metrics_delay_seconds = 120
  # Bounded unit tags that YACE copies onto every AWS metric as tag_<key> labels, so dashboards can split
  # by fleet, relayer, resolver operator, or instance. Other tags are not exported.
  aws_metrics_exported_tags = ["Name", "FleetId", "RelayerId", "OperatorId"]
  aws_metrics_config = yamlencode({
    apiVersion   = "v1alpha1"
    "sts-region" = var.region
    discovery = {
      exportedTagsOnMetrics = { for namespace in keys(var.aws_metrics_jobs) : namespace => local.aws_metrics_exported_tags }
      jobs = [for namespace, job in var.aws_metrics_jobs : {
        type    = namespace
        regions = [var.region]
        # Several envs can share one account. YACE matches the value as an unanchored regex, so the anchors
        # stop dev from also matching devnext.
        searchTags                = [{ key = "Environment", value = "^${var.env_name}$" }]
        dimensionNameRequirements = job.dimensions
        period                    = var.aws_metrics_interval_seconds
        # Two periods, so a metric whose newest period has no data yet keeps its previous value.
        length = 2 * var.aws_metrics_interval_seconds
        delay  = local.aws_metrics_delay_seconds
        metrics = [for metric in job.metrics : {
          name       = metric.name
          statistics = metric.statistics
          nilToZero  = metric.nil_to_zero
        }]
      }]
    }
  })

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
    aws_metrics_port       = local.aws_metrics_port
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

# Ingress is the producer allowlist: OTLP from the named producer security groups, the peered VPCs'
# CIDRs, and the client CIDRs, nothing else. Egress stays open for the Docker Hub image pull and the
# CloudWatch Logs API, and the global HTTPS OTLP endpoint, via the subnets' NAT.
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

resource "aws_vpc_security_group_ingress_rule" "otlp_from_client_cidr" {
  for_each = var.client_cidrs

  security_group_id = aws_security_group.collector.id
  description       = "OTLP/HTTP from ${each.key}."
  ip_protocol       = "tcp"
  from_port         = var.otlp_port
  to_port           = var.otlp_port
  cidr_ipv4         = each.value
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
  description        = local.global_enabled ? "Oxide OTel collector task role: EMF log writes and AWS metric reads." : "Oxide OTel collector task role: EMF log writes only."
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

# Read-only grants for YACE, which shares the task role: CloudWatch metric reads, tag discovery, and the
# Auto Scaling and API Gateway list calls that YACE makes for those two namespaces. Of these calls, only
# API Gateway supports resource-level permissions. No iam:ListAccountAliases: YACE runs with that lookup off.
data "aws_iam_policy_document" "aws_metrics" {
  statement {
    sid = "ReadAwsMetrics"
    actions = [
      "cloudwatch:GetMetricData",
      "cloudwatch:ListMetrics",
      "tag:GetResources",
      "autoscaling:DescribeAutoScalingGroups",
    ]
    resources = ["*"]
  }

  statement {
    sid     = "ListApiGateways"
    actions = ["apigateway:GET"]
    resources = [
      "arn:aws:apigateway:${var.region}::/restapis",
      "arn:aws:apigateway:${var.region}::/apis",
    ]
  }
}

resource "aws_iam_role_policy" "aws_metrics" {
  count = local.global_enabled ? 1 : 0

  name   = "aws-metric-reads"
  role   = aws_iam_role.task.id
  policy = data.aws_iam_policy_document.aws_metrics.json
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

# Not essential: a YACE failure stops only the AWS metrics, never the collector, and ECS restarts it.
# YACE reads its config only from a file. Its image is busybox-based, so a shell writes the
# Terraform-rendered config from the environment to /tmp and then runs YACE in its place.
locals {
  aws_metrics_container = {
    name       = "aws-metrics"
    image      = var.aws_metrics_image
    essential  = false
    memory     = 128
    entryPoint = ["/bin/sh", "-c"]
    command = [join(" ", [
      "printf '%s' \"$YACE_CONFIG\" > /tmp/yace.yml &&",
      "exec /bin/yace -config.file=/tmp/yace.yml",
      "-listen-address=127.0.0.1:${local.aws_metrics_port}",
      "-scraping-interval=${var.aws_metrics_interval_seconds}",
      "-disable-account-alias-lookup",
    ])]
    environment = [
      { name = "YACE_CONFIG", value = local.aws_metrics_config },
    ]
    restartPolicy = { enabled = true }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.collector.name
        awslogs-region        = var.region
        awslogs-stream-prefix = "aws-metrics"
      }
    }
  }
}

# With global forwarding on, the task doubles its memory for YACE: the collector keeps the 512 MiB its
# memory_limiter is sized against, and YACE has a hard limit far below the remainder.
resource "aws_ecs_task_definition" "collector" {
  family                   = local.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = local.global_enabled ? 1024 : 512
  task_role_arn            = aws_iam_role.task.arn
  execution_role_arn       = aws_iam_role.execution.arn

  container_definitions = jsonencode(concat([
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
  ], local.global_enabled ? [local.aws_metrics_container] : []))

  lifecycle {
    # AWS metrics come from CloudWatch. Sending them back through awsemf would copy them into the Oxide
    # namespace as paid custom metrics.
    precondition {
      condition = alltrue([
        for pipeline in values(yamldecode(local.collector_config).service.pipelines) :
        !contains(pipeline.receivers, "prometheus/aws") || pipeline.exporters == ["otlphttp/global"]
      ])
      error_message = "A pipeline that reads prometheus/aws must export only to otlphttp/global."
    }
  }
}

resource "aws_ecs_service" "collector" {
  depends_on = [aws_iam_role_policy.execution, aws_iam_role_policy.task, aws_iam_role_policy.aws_metrics]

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
