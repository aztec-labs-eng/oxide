terraform {
  required_version = ">= 1.15.0, < 1.16.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }

  backend "s3" {}
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      "oxide:managed-by" = "terraform"
      "oxide:scope"      = "account-substrate"
    }
  }
}

locals {
  node_version  = "v24.19.0"
  node_sha256   = "14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647"
  bake_revision = 1

  component_yaml = yamlencode({
    name          = "oxide-tee-host"
    description   = "Credential-free Nitro fleet host runtime."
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
                "rm -f /tmp/node.tar.xz",
              ]
            }
          },
        ]
      },
      {
        name = "validate"
        steps = [
          {
            name   = "fleet-host-prerequisites"
            action = "ExecuteBash"
            inputs = {
              commands = [
                "/usr/bin/node --version | grep -Fx ${local.node_version}",
                "nitro-cli --version",
                "docker --version",
                "jq --version",
                "socat -V | head -1",
                "systemctl is-enabled docker",
                "id -nG ec2-user | grep -w ne",
                "id -nG ec2-user | grep -w docker",
              ]
            }
          },
        ]
      },
    ]
  })

  bake_version = "1.0.${parseint(substr(sha256("${local.bake_revision}:${local.component_yaml}"), 0, 5), 16)}"
}

data "aws_iam_policy_document" "ec2_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "baker" {
  name               = "oxide-tee-host-ami-baker"
  description        = "Account substrate role for baking credential-free TEE fleet-host AMIs."
  assume_role_policy = data.aws_iam_policy_document.ec2_trust.json
}

resource "aws_iam_role_policy_attachment" "baker" {
  for_each = toset([
    "arn:aws:iam::aws:policy/EC2InstanceProfileForImageBuilder",
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
  ])
  role       = aws_iam_role.baker.name
  policy_arn = each.value
}

resource "aws_iam_instance_profile" "baker" {
  name = "oxide-tee-host-ami-baker"
  role = aws_iam_role.baker.name
}

resource "aws_imagebuilder_component" "host" {
  name     = "oxide-tee-host"
  platform = "Linux"
  version  = local.bake_version
  data     = local.component_yaml

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_imagebuilder_image_recipe" "host" {
  name         = "oxide-tee-host"
  version      = local.bake_version
  parent_image = "arn:aws:imagebuilder:${var.region}:aws:image/amazon-linux-2023-x86/x.x.x"

  component {
    component_arn = aws_imagebuilder_component.host.arn
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_imagebuilder_infrastructure_configuration" "host" {
  name                          = "oxide-tee-host"
  description                   = "Build infrastructure for the shared Oxide Nitro host AMI."
  instance_profile_name         = aws_iam_instance_profile.baker.name
  instance_types                = ["t3.medium"]
  terminate_instance_on_failure = true
}

resource "aws_imagebuilder_distribution_configuration" "host" {
  name        = "oxide-tee-host"
  description = "Retained, private TEE fleet-host AMIs in the substrate region."

  distribution {
    region = var.region
    ami_distribution_configuration {
      name = "oxide-tee-host-{{ imagebuilder:buildDate }}"
      ami_tags = {
        "Name"             = "oxide-tee-host"
        "oxide:managed-by" = "image-builder"
        "oxide:scope"      = "account-substrate"
      }
    }
  }
}

resource "aws_imagebuilder_image_pipeline" "host" {
  name                             = "oxide-tee-host"
  description                      = "Manually published TEE host AMIs; never environment-owned."
  image_recipe_arn                 = aws_imagebuilder_image_recipe.host.arn
  infrastructure_configuration_arn = aws_imagebuilder_infrastructure_configuration.host.arn
  distribution_configuration_arn   = aws_imagebuilder_distribution_configuration.host.arn
  enhanced_image_metadata_enabled  = true
  status                           = "ENABLED"
}

