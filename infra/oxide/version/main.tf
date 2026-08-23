# oxide per-version fleet
#
# One (env, version) tuple's fleet: the Cloud Map service enclaves register into, the
# launch template and ASG that run them, the ALB + Fargate router in front, and the registrar Lambda
# that admits each new host. Applied by the per-version deploy once build/enclave-fleet.sh has built and
# measured the artifacts, so every image and EIF this root references already exists.
#
# The version's runtime state (portal, l2-token, pcr0, enclave-url) stays in SSM, written by the
# deploy — Terraform managing those would fight the deploy role's put-parameter writes.

# =============================================================================
#  Locals
# =============================================================================

locals {
  # Every per-version resource is named from (env, version) so nothing has to be threaded
  # between the roots, the deploy, and a teardown.
  fleet_name       = "oxide-tee-${var.env_name}-${var.version_name}"
  router_service   = "oxide-tee-router-${var.env_name}-${var.version_name}"
  registrar_name   = "oxide-tee-registrar-${var.env_name}-${var.version_name}"
  event_rule_name  = "${local.fleet_name}-registrar"
  cloudmap_service = "tee-${var.version_name}"

  # Hook names the boot and drain agents on the host look for; the boot bundle reads them out of
  # /etc/default/oxide-tee-fleet.
  launch_hook_name = "oxide-registrar"
  drain_hook_name  = "oxide-drain"

  router_port = 8080

  # Both, or neither. Where the env declared them, the version answers on its own name under that apex and
  # plain HTTP stops being served.
  fleet_domain_name     = data.aws_ssm_parameter.fleet_domain_name.insecure_value
  fleet_certificate_arn = data.aws_ssm_parameter.fleet_certificate_arn.insecure_value
  fleet_https           = local.fleet_domain_name != "" && local.fleet_certificate_arn != ""
  fleet_hostname        = local.fleet_https ? "${var.version_name}.${local.fleet_domain_name}" : ""
  enclave_origin        = local.fleet_https ? "https://${local.fleet_hostname}" : "http://${aws_lb.fleet.dns_name}"
}

# ELB names cap at 32 characters and AWS truncates nothing — it rejects the call. A plan-time failure
# beats discovering it mid-deploy.
check "alb_name_fits" {
  assert {
    condition     = length(local.fleet_name) <= 32
    error_message = "ALB/target-group name '${local.fleet_name}' is ${length(local.fleet_name)} chars; the ELB limit is 32. Shorten version_name."
  }
}

# =============================================================================
#  Account guard + default tags
# =============================================================================

module "account" {
  source     = "../../modules/oxide-account"
  account_id = local.account_id
  env_name   = var.env_name
}

# =============================================================================
#  Cloud Map service
# =============================================================================
#
# Custom (pushed) health: the registrar flips an instance HEALTHY only after its L1+L2 registration
# lands, so an unregistered host is never routable.

resource "aws_service_discovery_service" "tee" {
  name         = local.cloudmap_service
  namespace_id = data.aws_ssm_parameter.cloudmap_namespace_id.insecure_value
  description  = "TEE fleet instances for one version. Registered by the registrar after L1+L2 registration."

  # `failure_threshold` is what makes this block real. An EMPTY `health_check_custom_config {}` is
  # accepted by Terraform and then silently dropped: the created service comes back with
  # HealthCheckCustomConfig null, `UpdateInstanceCustomHealthStatus` fails CustomHealthNotFound, and
  # the registrar can never mark an instance healthy — so no host is ever routable.
  #
  # Measured against provider 6.46 in us-east-1: empty block gives null, `failure_threshold = 1` gives
  # {"FailureThreshold": 1}. AWS pins the value to 1 whatever you pass; the argument's job here is to
  # stop the block being empty.
  health_check_custom_config {
    failure_threshold = 1
  }
}

# =============================================================================
#  Launch template
# =============================================================================
#
# Hosts hold no public address: the router and the registrar reach them inside the VPC, and their
# egress (EIF pull, ECR, SSM, package mirrors) goes through the fleet's NAT. Everything version-
# specific reaches an instance through the user-data boot config; the toolchain is baked into the AMI.

resource "aws_launch_template" "fleet" {
  name          = local.fleet_name
  image_id      = data.aws_ssm_parameter.tee_host_ami.insecure_value
  instance_type = var.instance_type
  ebs_optimized = true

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

  network_interfaces {
    device_index                = 0
    associate_public_ip_address = false
    security_groups             = [data.aws_ssm_parameter.host_security_group_id.insecure_value]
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

  user_data = base64encode(templatefile("${path.module}/host_user_data.sh.tftpl", {
    env_name                  = var.env_name
    version_name              = var.version_name
    region                    = local.region
    eif_bucket                = data.aws_ssm_parameter.eif_bucket.insecure_value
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
    tags = {
      Name         = "${local.fleet_name}-host"
      "oxide:tier" = "tee-host"
    }
  }
}

# =============================================================================
#  ALB + target group + listener
# =============================================================================

resource "aws_lb" "fleet" {
  # checkov:skip=CKV_AWS_150:Per-version ALBs are deleted with their version; deletion protection would make every teardown a two-step.
  name               = local.fleet_name
  load_balancer_type = "application"
  internal           = false
  subnets            = local.subnet_ids
  security_groups    = [data.aws_ssm_parameter.alb_security_group_id.insecure_value]

  # Must exceed the router's 190s upstream cap, or long sealed calls die at the edge.
  idle_timeout = 240

  drop_invalid_header_fields = true
}

# The Web ACL itself is the env's, created once by the bootstrap and published to SSM; every version's
# ALB attaches to that one ACL. The rule set is empty unless the env sets tee_fleet_geo_blocked_countries, so this
# association is what makes the geo block reach the fleet rather than a config the bootstrap can apply on its own.
resource "aws_wafv2_web_acl_association" "fleet" {
  resource_arn = aws_lb.fleet.arn
  web_acl_arn  = data.aws_ssm_parameter.web_acl_arn.insecure_value
}

resource "aws_lb_target_group" "fleet" {
  name        = local.fleet_name
  port        = local.router_port
  protocol    = "HTTP"
  vpc_id      = data.aws_subnet.fleet.vpc_id
  target_type = "ip"

  # Draining router tasks must be allowed to finish in-flight sealed calls.
  deregistration_delay = 200

  health_check {
    path                = "/health"
    interval            = 15
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

# Port 80 forwards where there is no certificate, and refuses where there is. A redirect would be the usual
# choice; this is an RPC endpoint, so a client that sent a sealed payload in clear should be told, not
# quietly retried against a URL it did not choose.
resource "aws_lb_listener" "fleet" {
  # checkov:skip=CKV_AWS_2:Plain HTTP only where the env has no certificate; the transport carries sealed payloads whose confidentiality comes from the enclave's key, not from TLS at the edge.
  # checkov:skip=CKV_AWS_103:The TLS policy is set on the 443 listener below, which exists whenever a certificate does.
  load_balancer_arn = aws_lb.fleet.arn
  port              = 80
  protocol          = "HTTP"

  dynamic "default_action" {
    for_each = local.fleet_https ? [] : [1]
    content {
      type             = "forward"
      target_group_arn = aws_lb_target_group.fleet.arn
    }
  }

  dynamic "default_action" {
    for_each = local.fleet_https ? [1] : []
    content {
      type = "fixed-response"
      fixed_response {
        content_type = "application/json"
        message_body = jsonencode({ error = "https-required" })
        status_code  = "421"
      }
    }
  }
}

resource "aws_lb_listener" "fleet_https" {
  count             = local.fleet_https ? 1 : 0
  load_balancer_arn = aws_lb.fleet.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = local.fleet_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.fleet.arn
  }
}

# The name is the version's, so it is created and destroyed with the version — which is the whole reason this
# is Terraform rather than a call in the deploy and a matching one in the teardown.
resource "aws_route53_record" "fleet" {
  count   = local.fleet_https ? 1 : 0
  zone_id = data.aws_route53_zone.fleet[0].zone_id
  name    = local.fleet_hostname
  type    = "A"

  alias {
    name                   = aws_lb.fleet.dns_name
    zone_id                = aws_lb.fleet.zone_id
    evaluate_target_health = true
  }
}

# =============================================================================
#  Router (Fargate)
# =============================================================================
#
# The router resolves the version's Cloud Map service and round-robins sealed calls across healthy,
# non-draining enclaves. Its log group is env-scoped (shared across versions, one stream
# prefix each), so ECS creates it rather than this root owning it.

resource "aws_ecs_task_definition" "router" {
  family                   = local.router_service
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 1024
  memory                   = 2048
  execution_role_arn       = data.aws_ssm_parameter.router_execution_role_arn.insecure_value
  task_role_arn            = data.aws_ssm_parameter.router_task_role_arn.insecure_value

  container_definitions = jsonencode([
    {
      name      = "router"
      image     = var.router_image
      essential = true
      portMappings = [
        { containerPort = local.router_port, protocol = "tcp" },
      ]
      environment = [
        { name = "OXIDE_ROUTER_CLOUDMAP_NAMESPACE", value = data.aws_ssm_parameter.cloudmap_namespace_name.insecure_value },
        { name = "OXIDE_ROUTER_CLOUDMAP_SERVICE", value = local.cloudmap_service },
        { name = "OXIDE_ROUTER_IP_BUDGET_TABLE", value = "oxide-tee-ip-budget-${var.env_name}" },
        { name = "OXIDE_ROUTER_IP_BUDGET_MB_PARAM", value = "${local.ssm_prefix}/shared/fleet/ip-budget-mb" },
        { name = "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", value = data.aws_ssm_parameter.otel_collector_endpoint.insecure_value },
        { name = "OTEL_RESOURCE_ATTRIBUTES", value = "service.version=${var.version_name}" },
        { name = "AWS_REGION", value = local.region },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = "/oxide/${var.env_name}/tee-router"
          "awslogs-region"        = local.region
          "awslogs-stream-prefix" = var.version_name
          "awslogs-create-group"  = "true"
        }
      }
    },
  ])
}

resource "aws_ecs_service" "router" {
  name                              = local.router_service
  cluster                           = data.aws_ssm_parameter.ecs_cluster.insecure_value
  task_definition                   = aws_ecs_task_definition.router.arn
  desired_count                     = var.router_count
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 60

  network_configuration {
    subnets          = local.subnet_ids
    security_groups  = [data.aws_ssm_parameter.router_security_group_id.insecure_value]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.fleet.arn
    container_name   = "router"
    container_port   = local.router_port
  }

  depends_on = [aws_lb_listener.fleet]
}

# =============================================================================
#  Registrar Lambda + launch-hook wiring
# =============================================================================
#
# In-VPC so it can reach hosts on their private IPs; its own egress (L1 RPC, Aztec node, CRS) goes
# through the NAT. Proving the L2 consume runs bb.js WASM in-process, hence the memory and disk.

resource "aws_lambda_function" "registrar" {
  # checkov:skip=CKV_AWS_272:Code-signing applies to zip packages; this is a container image, pinned by the tag build/enclave-fleet.sh pushed and resolved to a digest at update time.
  # checkov:skip=CKV_AWS_116:A DLQ would collect events the launch hook has already ABANDONed and replaced; the hook timeout is the backstop, not a queue.
  function_name = local.registrar_name
  description   = "Registers new ${var.version_name} fleet enclaves on L1/L2, admits them to Cloud Map, releases the launch hook."
  role          = data.aws_ssm_parameter.registrar_role_arn.insecure_value

  package_type = "Image"
  image_uri    = var.registrar_image

  memory_size = 4096
  timeout     = 900

  ephemeral_storage {
    size = 2048
  }

  environment {
    variables = {
      OXIDE_ENV                           = var.env_name
      OXIDE_VERSION                       = var.version_name
      OXIDE_CLOUDMAP_SERVICE_ID           = aws_service_discovery_service.tee.id
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = data.aws_ssm_parameter.otel_collector_endpoint.insecure_value
      OTEL_RESOURCE_ATTRIBUTES            = "service.version=${var.version_name}"
      HOME                                = "/tmp"
      CRS_PATH                            = "/tmp/.bb-crs"
    }
  }

  vpc_config {
    subnet_ids         = local.private_subnet_ids
    security_group_ids = [data.aws_ssm_parameter.registrar_security_group_id.insecure_value]
  }
}

resource "aws_cloudwatch_event_rule" "registrar" {
  name        = local.event_rule_name
  description = "Launch lifecycle hook -> registrar for ${local.fleet_name}"

  event_pattern = jsonencode({
    source        = ["aws.autoscaling"]
    "detail-type" = ["EC2 Instance-launch Lifecycle Action"]
    detail        = { AutoScalingGroupName = [local.fleet_name] }
  })
}

resource "aws_cloudwatch_event_target" "registrar" {
  rule      = aws_cloudwatch_event_rule.registrar.name
  target_id = "registrar"
  arn       = aws_lambda_function.registrar.arn

  # Registration is resumable; a retry continues where a timed-out invocation stopped. The launch
  # hook's own timeout (ABANDON -> replace) is the final backstop.
  retry_policy {
    maximum_retry_attempts       = 5
    maximum_event_age_in_seconds = 3600
  }
}

resource "aws_lambda_permission" "registrar_events" {
  statement_id  = "events-invoke"
  function_name = aws_lambda_function.registrar.function_name
  action        = "lambda:InvokeFunction"
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.registrar.arn
}

# =============================================================================
#  ASG
# =============================================================================
#
# Born at 0 capacity. fleet-launch approves the locally-measured PCR0 on the portal, renounces
# ownership, and only then raises the floor — so no enclave ever boots before its image is
# allow-listed. That raise is a deliberate out-of-band write, hence the ignore_changes below: this
# root owns the group's shape, the deploy owns its capacity.

resource "aws_autoscaling_group" "fleet" {
  name                = local.fleet_name
  min_size            = 0
  desired_capacity    = 0
  max_size            = var.max_size
  vpc_zone_identifier = local.private_subnet_ids

  health_check_type         = "EC2"
  health_check_grace_period = 600

  # The below-floor alarm reads GroupInServiceInstances, which is off by default.
  metrics_granularity = "1Minute"
  enabled_metrics     = ["GroupInServiceInstances", "GroupDesiredCapacity"]

  # A teardown must not wait on drain agents; the version's enclaves are being retired wholesale.
  force_delete = true

  launch_template {
    id      = aws_launch_template.fleet.id
    version = "$Latest"
  }

  dynamic "tag" {
    for_each = {
      Name            = "${local.fleet_name}-host"
      "oxide:tier"    = "tee-host"
      "oxide:env"     = var.env_name
      "oxide:version" = var.version_name
    }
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

# Standalone rather than initial_lifecycle_hook: initial hooks are write-once at group creation, so a
# changed timeout would silently never reach a live fleet. Capacity starts at 0, so there is no window
# in which an instance can launch before these exist.
resource "aws_autoscaling_lifecycle_hook" "launch" {
  name                   = local.launch_hook_name
  autoscaling_group_name = aws_autoscaling_group.fleet.name
  lifecycle_transition   = "autoscaling:EC2_INSTANCE_LAUNCHING"
  heartbeat_timeout      = 3600
  default_result         = "ABANDON"
}

resource "aws_autoscaling_lifecycle_hook" "drain" {
  name                   = local.drain_hook_name
  autoscaling_group_name = aws_autoscaling_group.fleet.name
  lifecycle_transition   = "autoscaling:EC2_INSTANCE_TERMINATING"
  heartbeat_timeout      = 900
  default_result         = "CONTINUE"
}
