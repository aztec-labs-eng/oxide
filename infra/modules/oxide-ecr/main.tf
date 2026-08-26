terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# ECR repository wrapper. Defaults are non-negotiable for everything we ship
# from cd-dev (EIF wrapper image, proxy bundle image, ops scripts image):
#
#   - IMMUTABLE tags. Once `dev-2026.05.18` is pushed, the same image SHA
#     always lives at that tag. Rebuilds get a new tag (`-2`, `-3`); no
#     silent overwrite.
#   - KMS encryption. Defaults to the AWS-managed alias/aws/ecr; pass a CMK
#   - Scan on push. The Amazon scanner runs on every image; results show up
#     in ECR console and Inspector.
#   - Lifecycle policy: retain every tagged image, prune untagged images
#     older than 14 days. Tagged images are immutable and durable; untagged
#     ones are intermediate build layers that pile up otherwise.

resource "aws_ecr_repository" "this" {
  for_each = var.repositories

  name                 = each.key
  image_tag_mutability = "IMMUTABLE"

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = var.kms_key_arn == "" ? null : var.kms_key_arn
  }

  image_scanning_configuration {
    scan_on_push = true
  }

  force_delete = var.force_delete

  tags = merge(var.tags, each.value.tags, {
    "oxide:purpose" = each.value.description
  })
}

# Same lifecycle policy across every repo this module owns — repos that need
# bespoke retention should not use this wrapper.
locals {
  lifecycle_policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Retain the ten newest immutable BuildKit caches."
        selection = {
          tagStatus     = "tagged"
          tagPrefixList = ["buildcache-v1-"]
          countType     = "imageCountMoreThan"
          countNumber   = 10
        }
        action = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "Prune untagged images older than ${var.untagged_retention_days} days."
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countUnit   = "days"
          countNumber = var.untagged_retention_days
        }
        action = { type = "expire" }
      },
    ]
  })
}

resource "aws_ecr_lifecycle_policy" "this" {
  for_each = aws_ecr_repository.this

  repository = each.value.name
  policy     = local.lifecycle_policy
}
