locals {
  pool_name = "${var.name}-${var.release.id}"
  bootstrap = {
    schemaVersion = 2
    awsRegion     = data.aws_region.current.region
    releaseId     = var.release.id
    manifest = {
      bucket    = var.release.manifest_bucket
      key       = var.release.manifest_key
      versionId = var.release.manifest_version_id
      sha256    = lower(var.release.manifest_sha256)
    }
    eif = {
      bucket = var.release.manifest_bucket
      key    = var.release.eif_object_key
      sha256 = lower(var.release.eif_sha256)
    }
    measurements = {
      PCR0 = upper(var.release.pcr0)
      PCR1 = upper(var.release.pcr1)
      PCR2 = upper(var.release.pcr2)
    }
    sourceCommit = lower(var.release.source_commit)
    bridgeContext = {
      PORTAL_ADDRESS   = lower(var.release.bridge_context.portal_address)
      L1_CHAIN_ID      = var.release.bridge_context.l1_chain_id
      L2_TOKEN_ADDRESS = lower(var.release.bridge_context.l2_token_address)
      ROLLUP_VERSION   = var.release.bridge_context.rollup_version
    }
    hostRuntimeBundle = {
      bucket    = var.release.host_runtime_bundle.bucket
      key       = var.release.host_runtime_bundle.key
      versionId = var.release.host_runtime_bundle.version_id
      sha256    = var.release.host_runtime_bundle.sha256
    }
    proxyBundle = {
      bucket    = var.release.proxy_bundle.bucket
      key       = var.release.proxy_bundle.key
      versionId = var.release.proxy_bundle.version_id
      sha256    = var.release.proxy_bundle.sha256
    }
    hostProxyPort    = var.host_proxy_port
    enclaveCpuCount  = var.enclave_cpu_count
    enclaveMemoryMiB = var.enclave_memory_mib
  }
}

resource "aws_cloudwatch_log_group" "host" {
  name              = "/oxide/tee/${local.pool_name}/host"
  retention_in_days = var.log_retention_days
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
    heartbeat_timeout    = 3600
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
}

resource "aws_cloudwatch_metric_alarm" "missing_host" {
  alarm_name          = "${local.pool_name}-no-inservice-host"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 2
  metric_name         = "GroupInServiceInstances"
  namespace           = "AWS/AutoScaling"
  period              = 60
  statistic           = "Minimum"
  threshold           = var.desired_capacity
  treat_missing_data  = "breaching"
  alarm_description   = "ASG has fewer InService hosts than requested; registry admission is a separate gate."
  dimensions          = { AutoScalingGroupName = aws_autoscaling_group.host.name }
}
