data "aws_subnet" "tee_host_build" {
  id         = local.network.service_subnet_ids[0]
  depends_on = [aws_ssm_parameter.environment]
}

data "aws_ami" "tee_host_parent" {
  owners = ["amazon"]

  filter {
    name   = "image-id"
    values = [lookup(var.tee_host_parent_ami_ids, local.aws_region, "")]
  }

  lifecycle {
    precondition {
      condition     = contains(keys(var.tee_host_parent_ami_ids), local.aws_region)
      error_message = "tee_host_parent_ami_ids has no reviewed parent AMI for ${local.aws_region}."
    }
  }
}

locals {
  tee_host_bake_version = "1.0.${var.tee_host_bake_revision}"
  tee_host_ami_id       = one(aws_imagebuilder_image.tee_host.output_resources[0].amis).image
}

resource "aws_security_group" "tee_host_build" {
  name        = "${local.root_resource_prefix}-tee-host-image-builder-${var.environment}"
  description = "Temporary TEE host AMI build instances"
  vpc_id      = local.network.vpc_id
}

resource "aws_vpc_security_group_egress_rule" "tee_host_build" {
  security_group_id = aws_security_group.tee_host_build.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
  description       = "Download AL2023 packages and pinned Node archive"
}

resource "aws_iam_role" "tee_host_image_builder" {
  name = "${local.root_resource_prefix}-tee-host-image-builder-${var.environment}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ec2.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "tee_host_image_builder" {
  for_each = toset([
    "EC2InstanceProfileForImageBuilder",
    "AmazonSSMManagedInstanceCore",
  ])
  role       = aws_iam_role.tee_host_image_builder.name
  policy_arn = "arn:aws:iam::aws:policy/${each.value}"
}

resource "aws_iam_instance_profile" "tee_host_image_builder" {
  name = aws_iam_role.tee_host_image_builder.name
  role = aws_iam_role.tee_host_image_builder.name
}

resource "aws_imagebuilder_component" "tee_host" {
  name     = "${local.root_resource_prefix}-tee-host-${var.environment}"
  platform = "Linux"
  version  = local.tee_host_bake_version
  data = templatefile("${path.module}/tee_host_ami_component.yml.tftpl", {
    node_version = var.tee_host_node_version
    node_sha256  = var.tee_host_node_sha256
  })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_imagebuilder_image_recipe" "tee_host" {
  name         = "${local.root_resource_prefix}-tee-host-${var.environment}"
  version      = local.tee_host_bake_version
  parent_image = data.aws_ami.tee_host_parent.id

  component {
    component_arn = aws_imagebuilder_component.tee_host.arn
  }

  block_device_mapping {
    device_name = "/dev/xvda"
    ebs {
      delete_on_termination = "true"
      encrypted             = "true"
      volume_size           = 20
      volume_type           = "gp3"
    }
  }

  lifecycle {
    create_before_destroy = true

    precondition {
      condition = (
        data.aws_ami.tee_host_parent.architecture == "x86_64" &&
        data.aws_ami.tee_host_parent.virtualization_type == "hvm"
      )
      error_message = "The pinned TEE host parent must be an x86_64 HVM AMI."
    }
  }
}

resource "aws_imagebuilder_infrastructure_configuration" "tee_host" {
  name                          = "${local.root_resource_prefix}-tee-host-${var.environment}"
  instance_profile_name         = aws_iam_instance_profile.tee_host_image_builder.name
  instance_types                = ["t3.medium"]
  subnet_id                     = data.aws_subnet.tee_host_build.id
  security_group_ids            = [aws_security_group.tee_host_build.id]
  terminate_instance_on_failure = true

  instance_metadata_options {
    http_tokens = "required"
  }

  depends_on = [
    aws_iam_role_policy_attachment.tee_host_image_builder,
    aws_vpc_security_group_egress_rule.tee_host_build,
  ]

  lifecycle {
    precondition {
      condition = (
        local.network.environment == var.environment &&
        local.network.network_id == local.network_id &&
        local.network.account_id == data.aws_caller_identity.current.account_id &&
        local.network.region == local.aws_region &&
        data.aws_subnet.tee_host_build.vpc_id == local.network.vpc_id &&
        !data.aws_subnet.tee_host_build.map_public_ip_on_launch
      )
      error_message = "The TEE host build subnet must be private in the environment's shared VPC."
    }
  }
}

# This one-off image resource has no schedule. A new recipe version starts a new
# bake; ordinary root applies keep the current AMI.
resource "aws_imagebuilder_image" "tee_host" {
  image_recipe_arn                 = aws_imagebuilder_image_recipe.tee_host.arn
  infrastructure_configuration_arn = aws_imagebuilder_infrastructure_configuration.tee_host.arn

  image_tests_configuration {
    image_tests_enabled = true
    timeout_minutes     = 60
  }

  timeouts {
    create = "90m"
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_ssm_parameter" "tee_host_ami" {
  name      = "${local.ssm_prefix}/shared/tee-host/ami"
  type      = "String"
  data_type = "aws:ec2:image"
  value     = local.tee_host_ami_id
}
