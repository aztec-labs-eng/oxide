terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

locals {
  node_version  = "v24.19.0"
  node_sha256   = "14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647"
  bake_revision = 1

  host_component_yaml = yamlencode({
    name          = "oxide-tee-host"
    description   = "TEE fleet host toolchain: Nitro CLI, Docker, socat, jq, pinned Node."
    schemaVersion = "1.0"
    phases = [
      {
        name = "build"
        steps = [
          {
            name   = "packages"
            action = "ExecuteBash"
            inputs = {
              commands = [
                "dnf install -y aws-nitro-enclaves-cli aws-nitro-enclaves-cli-devel docker jq socat tar gzip amazon-cloudwatch-agent logrotate",
                "systemctl enable docker",
                "usermod -aG ne ec2-user",
                "usermod -aG docker ec2-user",
              ]
            }
          },
          {
            name   = "node"
            action = "ExecuteBash"
            inputs = {
              commands = [
                "curl -fsSLo /tmp/node.tar.xz https://nodejs.org/dist/${local.node_version}/node-${local.node_version}-linux-x64.tar.xz",
                "echo '${local.node_sha256}  /tmp/node.tar.xz' | sha256sum -c -",
                "mkdir -p /opt/node",
                "tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1",
                "ln -sf /opt/node/bin/node /usr/bin/node",
                "rm /tmp/node.tar.xz",
              ]
            }
          },
        ]
      },
      {
        name = "validate"
        steps = [
          {
            name   = "versions"
            action = "ExecuteBash"
            inputs = {
              commands = [
                "/usr/bin/node --version",
                "nitro-cli --version",
                "docker --version",
                "socat -V | head -1",
              ]
            }
          },
        ]
      },
    ]
  })

  bake_version = "1.0.${parseint(substr(sha256("${local.bake_revision}:${local.host_component_yaml}"), 0, 5), 16)}"
}

data "aws_iam_policy_document" "ec2_trust" {
  statement {
    sid     = "EC2AssumesThisRole"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ami_builder" {
  name               = "oxide-tee-ami-builder-${var.deployment_env_name}"
  description        = "Image Builder build instance for the fleet host AMI."
  assume_role_policy = data.aws_iam_policy_document.ec2_trust.json
}

resource "aws_iam_role_policy_attachment" "ami_builder" {
  for_each = toset([
    "arn:aws:iam::aws:policy/EC2InstanceProfileForImageBuilder",
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
  ])
  role       = aws_iam_role.ami_builder.name
  policy_arn = each.value
}

resource "aws_iam_instance_profile" "ami_builder" {
  name = "oxide-tee-ami-builder-${var.deployment_env_name}"
  role = aws_iam_role.ami_builder.name
}

resource "aws_imagebuilder_component" "host" {
  name     = "oxide-tee-host-${var.deployment_env_name}"
  platform = "Linux"
  version  = local.bake_version
  data     = local.host_component_yaml
  tags     = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_imagebuilder_image_recipe" "host" {
  name         = "oxide-tee-host-${var.deployment_env_name}"
  version      = local.bake_version
  parent_image = "arn:aws:imagebuilder:${var.region}:aws:image/amazon-linux-2023-x86/x.x.x"
  tags         = var.tags

  component {
    component_arn = aws_imagebuilder_component.host.arn
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_imagebuilder_infrastructure_configuration" "host" {
  name                          = "oxide-tee-host-${var.deployment_env_name}"
  instance_profile_name         = aws_iam_instance_profile.ami_builder.name
  instance_types                = ["t3.medium"]
  terminate_instance_on_failure = true
  tags                          = var.tags
}

resource "aws_imagebuilder_image" "host" {
  image_recipe_arn                 = aws_imagebuilder_image_recipe.host.arn
  infrastructure_configuration_arn = aws_imagebuilder_infrastructure_configuration.host.arn
  tags                             = var.tags

  timeouts {
    create = "90m"
  }

  lifecycle {
    create_before_destroy = true
  }
}
