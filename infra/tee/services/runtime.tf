data "aws_s3_object" "host" {
  for_each      = { for release in var.releases : release.id => release }
  bucket        = var.catalog_bucket
  key           = each.value.host_release.path
  download_body = true
  lifecycle {
    postcondition {
      condition     = sha256(base64decode(self.body_base64)) == each.value.host_release.sha256
      error_message = "Selected host release bytes differ from SHA256."
    }
  }
}

data "aws_s3_object" "bridge_factory" {
  bucket        = var.catalog_bucket
  key           = var.bridge_factory.path
  download_body = true
  lifecycle {
    postcondition {
      condition     = sha256(base64decode(self.body_base64)) == var.bridge_factory.sha256
      error_message = "Selected bridge factory record bytes differ from SHA256."
    }
  }
}

locals {
  platform = data.terraform_remote_state.platform.outputs
  # Terraform does not save a null output, so the attribute is missing when the env has no forwarder.
  log_forwarder_arn = try(local.platform.log_forwarder_arn, null)
  domain_name       = "${var.fleet_id}.${var.domain}"
  bridge_factory    = jsondecode(base64decode(data.aws_s3_object.bridge_factory.body_base64))
  hosts             = { for id, object in data.aws_s3_object.host : id => jsondecode(base64decode(object.body_base64)) }
  # Every release registers its enclaves on the fleet's one TeeRegistry.
  releases_json = jsonencode([for release in var.releases : {
    id          = release.id
    asgName     = local.asg_names[release.id]
    hostRelease = release.host_release
    teeRegistry = {
      address         = var.tee_registry.address
      deploymentBlock = var.tee_registry.deployment_block
      codeHash        = var.tee_registry.code_hash
      l1ChainId       = var.tee_registry.l1_chain_id
      rollupVersion   = var.tee_registry.rollup_version
    }
  }])
}

resource "terraform_data" "timing_gate" {
  input = var.drain_ms
  lifecycle {
    precondition {
      condition     = var.drain_ms + var.router_view_ms < 300000
      error_message = "Drain plus router view must fit inside the 300-second termination hook."
    }
  }
}

resource "aws_security_group" "alb" {
  name_prefix = "${local.name}-alb-"
  vpc_id      = local.platform.vpc_id
}
resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}
resource "aws_vpc_security_group_egress_rule" "alb_to_router" {
  security_group_id            = aws_security_group.alb.id
  referenced_security_group_id = local.platform.router_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
}
resource "aws_vpc_security_group_ingress_rule" "router_from_alb" {
  security_group_id            = local.platform.router_security_group_id
  referenced_security_group_id = aws_security_group.alb.id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
}

resource "aws_lb" "public" {
  name                       = "${local.short}-router"
  load_balancer_type         = "application"
  internal                   = false
  security_groups            = [aws_security_group.alb.id]
  subnets                    = local.platform.public_subnet_ids
  idle_timeout               = 210
  enable_deletion_protection = true
}
resource "aws_lb_target_group" "router" {
  name                 = "${local.short}-router"
  port                 = 8080
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = local.platform.vpc_id
  deregistration_delay = 30
  health_check {
    path                = "/health"
    matcher             = "200"
    healthy_threshold   = 2
    unhealthy_threshold = 2
    interval            = 15
    timeout             = 5
  }
}
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.public.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = data.aws_ssm_parameter.tee_ingress_certificate_arn.value
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.router.arn
  }
}
resource "aws_route53_record" "router" {
  zone_id = var.public_zone_id
  name    = local.domain_name
  type    = "A"
  alias {
    name                   = aws_lb.public.dns_name
    zone_id                = aws_lb.public.zone_id
    evaluate_target_health = true
  }
}

resource "aws_ecs_cluster" "fleet" {
  name = "${local.name}-fleet"
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}
resource "aws_cloudwatch_log_group" "router" {
  name              = "/oxide/tee/${local.name}/router"
  retention_in_days = 30
}
resource "aws_cloudwatch_log_group" "registrar" {
  name              = "/oxide/tee/${local.name}/registrar"
  retention_in_days = 30
}
resource "aws_cloudwatch_log_subscription_filter" "forwarder" {
  for_each        = local.log_forwarder_arn == null ? {} : { router = aws_cloudwatch_log_group.router.name, registrar = aws_cloudwatch_log_group.registrar.name }
  name            = "oxide-log-forwarder"
  log_group_name  = each.value
  filter_pattern  = ""
  destination_arn = local.log_forwarder_arn
}

resource "aws_ecs_task_definition" "router" {
  family                   = "${local.name}-router"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = 1024
  memory                   = 2048
  execution_role_arn       = aws_iam_role.router_execution.arn
  task_role_arn            = aws_iam_role.router_task.arn
  container_definitions = jsonencode([{
    name         = "router"
    image        = var.router_image
    essential    = true
    portMappings = [{ containerPort = 8080, protocol = "tcp" }]
    environment = [
      { name = "AWS_REGION", value = var.aws_region },
      { name = "OXIDE_ROUTER_REGISTRY_TABLE", value = local.platform.identity_registry_table },
      { name = "OXIDE_ROUTER_IP_BUDGET_TABLE", value = aws_dynamodb_table.ip_budget.name },
      { name = "OXIDE_ROUTER_IP_BUDGET_MB_PARAM", value = aws_ssm_parameter.ip_budget_mb.name },
      { name = "OXIDE_ROUTER_MAX_VIEW_AGE_MS", value = tostring(var.router_view_ms) },
      { name = "OXIDE_FLEET_ID", value = var.fleet_id },
      { name = "OTEL_RESOURCE_ATTRIBUTES", value = "service.version=${var.router_version}" },
      { name = "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", value = local.platform.otel_metrics_endpoint_url },
      { name = "LOG_JSON", value = "1" },
    ]
    healthCheck = {
      command  = ["CMD-SHELL", "node -e \"fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
      interval = 30, timeout = 5, retries = 3, startPeriod = 30
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = { "awslogs-group" = aws_cloudwatch_log_group.router.name,
      "awslogs-region" = var.aws_region, "awslogs-stream-prefix" = "router" }
    }
  }])
}

resource "aws_ecs_task_definition" "registrar" {
  family                   = "${local.name}-registrar"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = 4096
  memory                   = 16384
  ephemeral_storage { size_in_gib = 50 }
  execution_role_arn = aws_iam_role.registrar_execution.arn
  task_role_arn      = aws_iam_role.registrar_task.arn
  container_definitions = jsonencode([{
    name         = "registrar"
    image        = var.registrar_image
    essential    = true
    portMappings = [{ containerPort = 8081, protocol = "tcp" }]
    environment = [
      { name = "AWS_REGION", value = var.aws_region },
      { name = "OXIDE_ENVIRONMENT", value = var.environment },
      { name = "OXIDE_FLEET_RELEASES_JSON", value = local.releases_json },
      { name = "OXIDE_CATALOG_BUCKET", value = var.catalog_bucket },
      { name = "OXIDE_CATALOG_PREFIX", value = var.catalog_prefix },
      { name = "OXIDE_FLEET_CLAIM_TABLE", value = aws_dynamodb_table.claims.name },
      { name = "OXIDE_FLEET_JOB_TABLE", value = aws_dynamodb_table.jobs.name },
      { name = "OXIDE_FLEET_L1_LOCK_TABLE", value = aws_dynamodb_table.l1_lock.name },
      { name = "OXIDE_FLEET_REGISTRY_TABLE", value = local.platform.identity_registry_table },
      { name = "OXIDE_FLEET_QUEUE_URL", value = aws_sqs_queue.lifecycle.id },
      { name = "OXIDE_FLEET_HOST_PROXY_PORT", value = tostring(local.platform.host_proxy_port) },
      { name = "OXIDE_FLEET_LEASE_MS", value = tostring(var.lease_ms) },
      { name = "OXIDE_FLEET_DRAIN_MS", value = tostring(var.drain_ms) },
      { name = "OXIDE_FLEET_ROUTER_VIEW_MS", value = tostring(var.router_view_ms) },
      { name = "OXIDE_FLEET_VERSION", value = var.registrar_version },
      { name = "OXIDE_FLEET_ID", value = var.fleet_id },
      { name = "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", value = local.platform.otel_metrics_endpoint_url },
      { name = "LOG_JSON", value = "1" },
    ]
    secrets = [
      { name = "L1_RPC_URL", valueFrom = data.aws_secretsmanager_secret.shared["l1-rpc-url"].arn },
      { name = "AZTEC_NODE_URL", valueFrom = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter${var.aztec_node_url_parameter}" },
      { name = "AZTEC_NODE_API_KEY", valueFrom = data.aws_secretsmanager_secret.shared["aztec-node-api-key"].arn },
      { name = "L1_PRIVATE_KEY", valueFrom = aws_secretsmanager_secret.registrar["registrar/l1-private-key"].arn },
    ]
    healthCheck = {
      command  = ["CMD-SHELL", "node -e \"fetch('http://127.0.0.1:8081/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
      interval = 30, timeout = 5, retries = 3, startPeriod = 90
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = { "awslogs-group" = aws_cloudwatch_log_group.registrar.name,
      "awslogs-region" = var.aws_region, "awslogs-stream-prefix" = "registrar" }
    }
  }])
}

resource "aws_ecs_service" "router" {
  name                               = "${local.name}-router"
  cluster                            = aws_ecs_cluster.fleet.id
  task_definition                    = aws_ecs_task_definition.router.arn
  desired_count                      = 2
  launch_type                        = "FARGATE"
  health_check_grace_period_seconds  = 60
  deployment_minimum_healthy_percent = 50
  deployment_maximum_percent         = 200
  network_configuration {
    subnets          = local.platform.service_subnet_ids
    security_groups  = [local.platform.router_security_group_id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.router.arn
    container_name   = "router"
    container_port   = 8080
  }
  depends_on = [aws_lb_listener.https]
}

resource "aws_ecs_service" "registrar" {
  name                               = "${local.name}-registrar"
  cluster                            = aws_ecs_cluster.fleet.id
  task_definition                    = aws_ecs_task_definition.registrar.arn
  desired_count                      = var.registrar_desired_count
  launch_type                        = "FARGATE"
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  network_configuration {
    subnets          = local.platform.service_subnet_ids
    security_groups  = [local.platform.registrar_security_group_id]
    assign_public_ip = false
  }
}
