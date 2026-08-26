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
  toolchain_script = filebase64("${path.module}/../../../deploy/build/remote/toolchain.sh")
  bake_revision    = 1
  bake_version = "1.0.${parseint(substr(sha256(
    "${local.bake_revision}:${local.toolchain_script}:${data.aws_ssm_parameter.ubuntu_2404.value}"
  ), 0, 5), 16)}"

  component_yaml = yamlencode({
    name          = "oxide-remote-builder"
    description   = "Pinned toolchain for disposable Oxide BuildKit workers."
    schemaVersion = "1.0"
    phases = [
      {
        name = "build"
        steps = [
          {
            name   = "install"
            action = "ExecuteBash"
            inputs = {
              commands = [
                "printf '%s' '${local.toolchain_script}' | base64 -d > /tmp/oxide-builder-toolchain.sh",
                "chmod 0755 /tmp/oxide-builder-toolchain.sh",
                "AZTEC_VERSION='5.2.0' FOUNDRY_VERSION='v1.4.1' bash /tmp/oxide-builder-toolchain.sh",
                "rm -f /tmp/oxide-builder-toolchain.sh",
              ]
            }
          },
        ]
      },
      {
        name = "validate"
        steps = [
          {
            name   = "cold-checkout-prerequisites"
            action = "ExecuteBash"
            inputs = {
              commands = [
                "export PATH=/root/.foundry/bin:/root/.aztec/current/bin:/root/.aztec/current/node_modules/.bin:/root/.aztec/bin:$PATH",
                "test -s /opt/oxide-builder/toolchain.sha256",
                "docker buildx version",
                "node --version | grep -Fx v24.19.0",
                "yq --version | grep -F v4.45.4",
                "printf 'schema_version: 1\\n' | yq -e -o=json '.' | jq -e '.schema_version == 1'",
                "aws --version 2>&1 | grep -F aws-cli/2.35.21",
                "forge --version",
                "aztec --version",
                "git --version",
                "jq --version",
              ]
            }
          },
        ]
      },
    ]
  })
}

data "aws_ssm_parameter" "ubuntu_2404" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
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
  name               = "oxide-remote-builder-ami-baker"
  description        = "Account substrate role for baking credential-free remote-builder AMIs."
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
  name = "oxide-remote-builder-ami-baker"
  role = aws_iam_role.baker.name
}

resource "aws_imagebuilder_component" "toolchain" {
  name     = "oxide-remote-builder"
  platform = "Linux"
  version  = local.bake_version
  data     = local.component_yaml

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_imagebuilder_image_recipe" "builder" {
  name         = "oxide-remote-builder"
  version      = local.bake_version
  parent_image = data.aws_ssm_parameter.ubuntu_2404.value

  component {
    component_arn = aws_imagebuilder_component.toolchain.arn
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_imagebuilder_infrastructure_configuration" "builder" {
  name                          = "oxide-remote-builder"
  description                   = "Build infrastructure for the shared Oxide remote-builder AMI."
  instance_profile_name         = aws_iam_instance_profile.baker.name
  instance_types                = ["c7i.2xlarge"]
  terminate_instance_on_failure = true
}

resource "aws_imagebuilder_distribution_configuration" "builder" {
  name        = "oxide-remote-builder"
  description = "Retained, versioned remote-builder AMIs in the substrate region."

  distribution {
    region = var.region
    ami_distribution_configuration {
      name = "oxide-remote-builder-{{ imagebuilder:buildDate }}"
      ami_tags = {
        "Name"             = "oxide-remote-builder"
        "oxide:managed-by" = "image-builder"
        "oxide:scope"      = "account-substrate"
      }
    }
  }
}

resource "aws_imagebuilder_image_pipeline" "builder" {
  name                             = "oxide-remote-builder"
  description                      = "Manually published remote-builder AMIs; never environment-owned."
  image_recipe_arn                 = aws_imagebuilder_image_recipe.builder.arn
  infrastructure_configuration_arn = aws_imagebuilder_infrastructure_configuration.builder.arn
  distribution_configuration_arn   = aws_imagebuilder_distribution_configuration.builder.arn
  enhanced_image_metadata_enabled  = true
  status                           = "ENABLED"
}
