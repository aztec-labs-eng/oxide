# The per-version TEE fleet. The fleet is born at capacity 0; the deploy's approve-pcr0 phase checks that the
# TeeRegistry trusts the locally measured PCR0 and only then raises the floor, so no enclave boots unless the
# TeeRegistry accepts its image. Runtime capacity stays outside this state (`ignore_changes`).

locals {
  fleet_name       = "oxide-tee-${var.deployment_env}-${var.version_name}"
  router_service   = "oxide-tee-router-${var.deployment_env}-${var.version_name}"
  registrar_name   = "oxide-tee-registrar-${var.deployment_env}-${var.version_name}"
  event_rule_name  = "${local.fleet_name}-registrar"
  cloudmap_service = "tee-${var.version_name}"

  launch_hook_name = "oxide-registrar"
  drain_hook_name  = "oxide-drain"
  router_port      = 8080

  fleet_hostname = local.https ? "${var.version_name}.${local.domain_name}" : ""
  enclave_origin = local.https ? "https://${local.fleet_hostname}" : "http://${aws_lb.fleet.dns_name}"

  host_tags = {
    Name                   = "${local.fleet_name}-host"
    "oxide:tier"           = "tee-host"
    "oxide:deployment-env" = var.deployment_env
    "oxide:version"        = var.version_name
  }
}

resource "aws_service_discovery_service" "tee" {
  depends_on   = [terraform_data.ownership]
  name         = local.cloudmap_service
  namespace_id = local.fleet["cloudmap-namespace-id"]
  description  = "TEE fleet instances for one version. Registered by the registrar after L1+L2 registration."

  # A teardown deregisters instances through this flag, so a version with a lost drain agent still
  # destroys in one pass.
  force_destroy = true

  # Custom (pushed) health: the registrar flips an instance HEALTHY only after L1+L2 registration.
  # FailureThreshold is the API's only accepted value, stated explicitly.
  health_check_custom_config {
    failure_threshold = 1
  }
}

resource "aws_launch_template" "fleet" {
  depends_on             = [terraform_data.ownership]
  name                   = local.fleet_name
  image_id               = data.aws_ssm_parameter.tee_host_ami.insecure_value
  instance_type          = var.instance_type
  ebs_optimized          = true
  update_default_version = true

  iam_instance_profile {
    arn = data.aws_ssm_parameter.tee_host_instance_profile_arn.insecure_value
  }

  enclave_options {
    enabled = true
  }

  monitoring {
    enabled = true
  }

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
    instance_metadata_tags      = "enabled"
  }

  # No public address: the host is reachable only from the router and the registrar, both inside the
  # VPC. Its egress (EIF pull, ECR, SSM) goes through the NAT.
  network_interfaces {
    device_index                = 0
    associate_public_ip_address = false
    security_groups             = [local.fleet["host-security-group-id"]]
    delete_on_termination       = true
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size = 50
      volume_type = "gp3"
      encrypted   = true
    }
  }

  # The host toolchain is baked into the fleet AMI (infra/modules/tee-fleet/ami.tf), so boot-time
  # dependencies are S3 + ECR only.
  user_data = base64encode(templatefile("${path.module}/host_user_data.sh.tftpl", {
    deployment_env            = var.deployment_env
    version                   = var.version_name
    region                    = data.aws_region.current.region
    eif_bucket                = local.fleet["eif-bucket"]
    eif_s3_key                = var.eif_s3_key # gitleaks:allow — an S3 object key, not a credential
    eif_sha256                = var.eif_sha256
    bundle_s3_key             = var.bundle_s3_key
    proxy_image               = var.proxy_image
    cloudmap_service_id       = aws_service_discovery_service.tee.id
    asg_name                  = local.fleet_name
    launch_hook_name          = local.launch_hook_name
    drain_hook_name           = local.drain_hook_name
    proxy_http_port           = local.router_port
    drain_grace_seconds       = var.drain_grace_seconds
    deregister_settle_seconds = var.deregister_settle_seconds
  }))

  tag_specifications {
    resource_type = "instance"
    tags          = local.host_tags
  }
}

resource "aws_lb" "fleet" {
  depends_on = [terraform_data.ownership]
  # checkov:skip=CKV_AWS_150:A version teardown deletes its ALB; deletion protection blocks the one-pass teardown.
  name               = local.fleet_name
  load_balancer_type = "application"
  internal           = false
  subnets            = local.subnet_ids
  security_groups    = [local.fleet["alb-security-group-id"]]

  # Must exceed the router's 190 s upstream cap, or long sealed calls die at the edge.
  idle_timeout = 240

  lifecycle {
    precondition {
      condition     = !local.https_partial
      error_message = "Incomplete fleet HTTPS configuration: publish /oxide/${var.deployment_env}/shared/fleet/{acm-certificate-arn,route53-zone-id,domain-name} together, or none of them."
    }
    precondition {
      condition     = local.https || !var.https_required
      error_message = "Fleet HTTPS configuration is required for ${var.deployment_env} but /oxide/${var.deployment_env}/shared/fleet/{acm-certificate-arn,route53-zone-id,domain-name} are not published."
    }
  }
}

resource "aws_wafv2_web_acl_association" "fleet" {
  depends_on   = [terraform_data.ownership]
  resource_arn = aws_lb.fleet.arn
  web_acl_arn  = local.fleet["web-acl-arn"]
}

resource "aws_lb_target_group" "fleet" {
  depends_on  = [terraform_data.ownership]
  name        = local.fleet_name
  port        = local.router_port
  protocol    = "HTTP"
  vpc_id      = data.aws_subnet.fleet.vpc_id
  target_type = "ip"

  # Draining router tasks finish their in-flight sealed calls.
  deregistration_delay = 200

  health_check {
    path                = "/health"
    interval            = 15
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

# Plaintext callers get a 403 once HTTPS exists; the version's published URL is the HTTPS one.
resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.fleet.arn
  port              = 80
  protocol          = "HTTP"

  dynamic "default_action" {
    for_each = local.https ? [] : [1]
    content {
      type             = "forward"
      target_group_arn = aws_lb_target_group.fleet.arn
    }
  }

  dynamic "default_action" {
    for_each = local.https ? [1] : []
    content {
      type = "fixed-response"
      fixed_response {
        status_code  = "403"
        content_type = "application/json"
        message_body = "{\"error\":\"https-required\"}"
      }
    }
  }

  # Plaintext is refused only once the HTTPS listener and the record exist, so a failed apply never
  # leaves a fleet with no reachable endpoint.
  depends_on = [terraform_data.ownership, aws_lb_listener.https, aws_route53_record.fleet]
}

resource "aws_lb_listener" "https" {
  depends_on = [terraform_data.ownership]
  count      = local.https ? 1 : 0

  load_balancer_arn = aws_lb.fleet.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = local.certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.fleet.arn
  }
}

resource "aws_route53_record" "fleet" {
  depends_on = [terraform_data.ownership]
  count      = local.https ? 1 : 0

  zone_id = local.hosted_zone_id
  name    = local.fleet_hostname
  type    = "A"

  alias {
    name                   = aws_lb.fleet.dns_name
    zone_id                = aws_lb.fleet.zone_id
    evaluate_target_health = false
  }
}

resource "aws_ecs_task_definition" "router" {
  depends_on               = [terraform_data.ownership]
  family                   = local.router_service
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "1024"
  memory                   = "2048"
  execution_role_arn       = local.fleet["router-execution-role-arn"]
  task_role_arn            = local.fleet["router-task-role-arn"]

  container_definitions = jsonencode([
    {
      name      = "router"
      image     = var.router_image
      essential = true
      portMappings = [
        { containerPort = local.router_port, protocol = "tcp" },
      ]
      environment = [
        { name = "OXIDE_ROUTER_CLOUDMAP_NAMESPACE", value = local.fleet["cloudmap-namespace-name"] },
        { name = "OXIDE_ROUTER_CLOUDMAP_SERVICE", value = local.cloudmap_service },
        # Standard OTel producer wiring: the private collector's OTLP endpoint plus the version
        # resource attribute. The collector stamps deployment.environment.name itself.
        { name = "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", value = data.aws_ssm_parameter.otel_collector_endpoint.insecure_value },
        { name = "OTEL_RESOURCE_ATTRIBUTES", value = "service.version=${var.version_name}" },
        # Bootstrap-created substrate (modules/tee-fleet), named by convention.
        { name = "OXIDE_ROUTER_IP_BUDGET_TABLE", value = "oxide-tee-ip-budget-${var.deployment_env}" },
        { name = "OXIDE_ROUTER_IP_BUDGET_MB_PARAM", value = "/oxide/${var.deployment_env}/shared/fleet/ip-budget-mb" },
        { name = "AWS_REGION", value = data.aws_region.current.region },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = "/oxide/${var.deployment_env}/tee-router"
          "awslogs-region"        = data.aws_region.current.region
          "awslogs-stream-prefix" = var.version_name
          "awslogs-create-group"  = "true"
        }
      }
    },
  ])
}

resource "aws_ecs_service" "router" {
  name                              = local.router_service
  cluster                           = data.aws_ecs_cluster.fleet.arn
  task_definition                   = aws_ecs_task_definition.router.arn
  desired_count                     = var.router_count
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 60

  network_configuration {
    subnets          = local.subnet_ids
    security_groups  = [local.fleet["router-security-group-id"]]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.fleet.arn
    container_name   = "router"
    container_port   = local.router_port
  }

  depends_on = [terraform_data.ownership, aws_lb_listener.http]
}

resource "aws_lambda_function" "registrar" {
  depends_on = [terraform_data.ownership]
  # checkov:skip=CKV_AWS_272:Lambda code signing does not support container images.
  # checkov:skip=CKV_AWS_116:A failed launch event is replaced by the lifecycle hook; no dead-letter queue.
  function_name = local.registrar_name
  description   = "Registers new ${var.version_name} fleet enclaves on L1/L2, admits them to Cloud Map, releases the launch hook."
  role          = local.fleet["registrar-role-arn"]

  package_type = "Image"
  image_uri    = var.registrar_image

  # Proving the L2 consume runs bb.js WASM in-process. 3008 MB is the Lambda memory quota of a new
  # AWS account; a larger value fails the create there.
  memory_size = 3008
  timeout     = 900

  ephemeral_storage {
    size = 2048
  }

  environment {
    variables = merge(
      {
        OXIDE_DEPLOYMENT_ENV                = var.deployment_env
        OXIDE_VERSION                       = var.version_name
        OXIDE_CLOUDMAP_SERVICE_ID           = aws_service_discovery_service.tee.id
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = data.aws_ssm_parameter.otel_collector_endpoint.insecure_value
        HOME                                = "/tmp"
        CRS_PATH                            = "/tmp/.bb-crs"
      },
      var.l1_priority_fee_gwei == "" ? {} : { OXIDE_L1_PRIORITY_FEE_GWEI = var.l1_priority_fee_gwei },
    )
  }

  # In the VPC so it reaches hosts on their private IPs; its own egress (L1 RPC, Aztec node, CRS)
  # goes through the NAT.
  vpc_config {
    subnet_ids         = local.private_subnet_ids
    security_group_ids = [local.fleet["registrar-security-group-id"]]
  }
}

resource "aws_cloudwatch_event_rule" "registrar" {
  depends_on  = [terraform_data.ownership]
  name        = local.event_rule_name
  description = "Launch lifecycle hook -> registrar for ${local.fleet_name}"

  event_pattern = jsonencode({
    source        = ["aws.autoscaling"]
    "detail-type" = ["EC2 Instance-launch Lifecycle Action"]
    detail        = { AutoScalingGroupName = [local.fleet_name] }
  })
}

resource "aws_cloudwatch_event_target" "registrar" {
  depends_on = [terraform_data.ownership]
  rule       = aws_cloudwatch_event_rule.registrar.name
  target_id  = "registrar"
  arn        = aws_lambda_function.registrar.arn

  # Registration is resumable; a retry continues where a timed-out invocation stopped. The launch
  # hook's own timeout (ABANDON -> replace) is the final backstop.
  retry_policy {
    maximum_retry_attempts       = 5
    maximum_event_age_in_seconds = 3600
  }
}

resource "aws_lambda_permission" "registrar_events" {
  depends_on    = [terraform_data.ownership]
  statement_id  = "events-invoke"
  function_name = aws_lambda_function.registrar.function_name
  action        = "lambda:InvokeFunction"
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.registrar.arn
}

resource "aws_autoscaling_group" "fleet" {
  depends_on          = [terraform_data.ownership]
  name                = local.fleet_name
  min_size            = 0
  desired_capacity    = 0
  max_size            = var.max_size
  vpc_zone_identifier = local.private_subnet_ids

  health_check_type         = "EC2"
  health_check_grace_period = 600

  # The below-floor alarm (approve-pcr0 phase) reads GroupInServiceInstances.
  metrics_granularity = "1Minute"
  enabled_metrics     = ["GroupInServiceInstances", "GroupDesiredCapacity"]

  # A teardown must not wait on drain agents.
  force_delete              = true
  wait_for_capacity_timeout = "0"

  launch_template {
    id      = aws_launch_template.fleet.id
    version = "$Latest"
  }

  dynamic "tag" {
    for_each = local.host_tags
    content {
      key                 = tag.key
      value               = tag.value
      propagate_at_launch = true
    }
  }

  lifecycle {
    ignore_changes = [min_size, desired_capacity]
  }
}

resource "aws_autoscaling_lifecycle_hook" "launch" {
  depends_on             = [terraform_data.ownership]
  name                   = local.launch_hook_name
  autoscaling_group_name = aws_autoscaling_group.fleet.name
  lifecycle_transition   = "autoscaling:EC2_INSTANCE_LAUNCHING"
  heartbeat_timeout      = 3600
  default_result         = "ABANDON"
}

resource "aws_autoscaling_lifecycle_hook" "drain" {
  depends_on             = [terraform_data.ownership]
  name                   = local.drain_hook_name
  autoscaling_group_name = aws_autoscaling_group.fleet.name
  lifecycle_transition   = "autoscaling:EC2_INSTANCE_TERMINATING"
  heartbeat_timeout      = 900
  default_result         = "CONTINUE"
}
