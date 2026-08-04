terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# EC2 host IAM role + instance profile for oxide-tee Nitro hosts. The tee-fleet module extends this
# role with the fleet's S3 / Cloud Map / lifecycle grants; the fleet's per-version launch template
# passes the profile. Nothing here launches an instance.

data "aws_iam_policy_document" "trust" {
  statement {
    sid     = "EC2AssumesThisRole"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

locals {
  # AmazonSSMManagedInstanceCore: Session Manager + Run Command + Patch Manager — the only operator
  # access path, since fleet hosts take no public address and carry no SSH key.
  # AmazonEC2ContainerRegistryReadOnly: hosts pull the tee-proxy image at boot.
  host_managed_policy_arns = [
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
    "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly",
  ]
}

resource "aws_iam_role" "host" {
  name               = "oxide-${var.name}-host"
  description        = "EC2 host role for oxide-tee Nitro enclaves (${var.name}). SSM Session Manager / Run Command + ECR read for the image pull."
  assume_role_policy = data.aws_iam_policy_document.trust.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "host" {
  for_each   = toset(local.host_managed_policy_arns)
  role       = aws_iam_role.host.name
  policy_arn = each.value
}

resource "aws_iam_instance_profile" "this" {
  name = "oxide-${var.name}-host"
  role = aws_iam_role.host.name
  tags = var.tags
}
