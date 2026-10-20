locals {
  pool_name                 = "${var.name}-${var.release.id}"
  admission_timeout_seconds = 3600
  missing_host_period       = 300
  bootstrap = {
    schemaVersion    = 3
    environment      = var.environment
    awsRegion        = data.aws_region.current.region
    releaseId        = var.release.id
    catalogBucket    = var.release.bucket
    catalogPrefix    = var.release.catalog_prefix
    hostRelease      = var.release.host_ref
    hostProxyPort    = var.host_proxy_port
    enclaveCpuCount  = var.enclave_cpu_count
    enclaveMemoryMiB = var.enclave_memory_mib
  }
}

resource "aws_cloudwatch_log_group" "host" {
  name              = "/oxide/tee/${local.pool_name}/host"
  retention_in_days = var.log_retention_days
}

resource "aws_cloudwatch_log_subscription_filter" "host" {
  count           = var.log_forwarder_arn == null ? 0 : 1
  name            = "oxide-log-forwarder"
  log_group_name  = aws_cloudwatch_log_group.host.name
  filter_pattern  = ""
  destination_arn = var.log_forwarder_arn
}

resource "aws_launch_template" "host" {
  name_prefix   = "${local.pool_name}-"
  image_id      = var.release.ami_id
  instance_type = var.instance_type
  user_data = base64encode(templatefile("${path.module}/user_data.sh.tftpl", {
    descriptor_base64 = base64encode(jsonencode(local.bootstrap))
  }))

  iam_instance_profile { name = aws_iam_instance_profile.host.name }
  enclave_options { enabled = true }

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required"
  }

  network_interfaces {
    associate_public_ip_address = false
    security_groups             = [var.security_group_id]
    delete_on_termination       = true
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = var.root_volume_gib
      volume_type           = "gp3"
      encrypted             = true
      delete_on_termination = true
    }
  }

  tag_specifications {
    resource_type = "instance"
    tags = {
      Name      = local.pool_name
      FleetId   = var.fleet_id
      ReleaseId = var.release.id
    }
  }
  tag_specifications {
    resource_type = "volume"
    tags = {
      Name      = local.pool_name
      FleetId   = var.fleet_id
      ReleaseId = var.release.id
    }
  }

  lifecycle {
    precondition {
      condition     = var.max_size >= var.desired_capacity
      error_message = "max_size must be at least desired_capacity."
    }
  }
}

resource "aws_autoscaling_group" "host" {
  name                      = local.pool_name
  min_size                  = var.desired_capacity
  max_size                  = var.max_size
  desired_capacity          = var.desired_capacity
  vpc_zone_identifier       = var.subnet_ids
  health_check_type         = "EC2"
  health_check_grace_period = 300
  wait_for_capacity_timeout = "0"
  enabled_metrics           = ["GroupInServiceInstances", "GroupDesiredCapacity"]

  launch_template {
    id      = aws_launch_template.host.id
    version = aws_launch_template.host.latest_version
  }

  # Initial hooks must be attached at ASG creation, before its first instance.
  # The registrar completes the launch hook only after on-chain and sealed
  # readiness gates. Failure or timeout abandons and replaces the instance.
  initial_lifecycle_hook {
    name                 = "tee-admission"
    lifecycle_transition = "autoscaling:EC2_INSTANCE_LAUNCHING"
    heartbeat_timeout    = local.admission_timeout_seconds
    default_result       = "ABANDON"
  }

  initial_lifecycle_hook {
    name                 = "tee-drain"
    lifecycle_transition = "autoscaling:EC2_INSTANCE_TERMINATING"
    heartbeat_timeout    = 300
    default_result       = "CONTINUE"
  }

  tag {
    key                 = "FleetId"
    value               = var.fleet_id
    propagate_at_launch = true
  }
  tag {
    key                 = "ReleaseId"
    value               = var.release.id
    propagate_at_launch = true
  }
  tag {
    key                 = "ManagedBy"
    value               = "terraform"
    propagate_at_launch = true
  }
  tag {
    key                 = "Environment"
    value               = var.environment
    propagate_at_launch = true
  }
}

resource "aws_cloudwatch_metric_alarm" "missing_host" {
  alarm_name          = "${local.pool_name}-no-inservice-host"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = local.admission_timeout_seconds / local.missing_host_period + 1
  metric_name         = "GroupInServiceInstances"
  namespace           = "AWS/AutoScaling"
  period              = local.missing_host_period
  statistic           = "Maximum"
  threshold           = var.desired_capacity
  treat_missing_data  = "breaching"
  alarm_description   = "ASG had fewer InService hosts than requested for longer than the admission hook timeout."
  dimensions          = { AutoScalingGroupName = aws_autoscaling_group.host.name }
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}
