resource "aws_ecr_repository" "tee_service" {
  for_each             = toset(["registrar", "router"])
  name                 = "oxidepoc-tee-${each.key}-${var.environment}"
  image_tag_mutability = "IMMUTABLE"

  encryption_configuration {
    encryption_type = "AES256"
  }
  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_repository" "shared_service" {
  for_each             = toset(["relayer", "resolver"])
  name                 = "oxide-${each.key}-${var.environment}"
  image_tag_mutability = "IMMUTABLE"

  encryption_configuration {
    encryption_type = "AES256"
  }
  image_scanning_configuration {
    scan_on_push = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

# BuildKit writes and replaces these tags on each build. Runtime repositories
# stay immutable and contain only images that have passed publication checks.
resource "aws_ecr_repository" "build_cache" {
  name                 = "oxide-build-cache-${var.environment}"
  image_tag_mutability = "MUTABLE"
  force_delete         = true

  encryption_configuration {
    encryption_type = "AES256"
  }
}

resource "aws_ecr_lifecycle_policy" "build_cache" {
  repository = aws_ecr_repository.build_cache.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Expire replaced BuildKit cache manifests after seven days"
      selection = {
        tagStatus   = "untagged"
        countType   = "sinceImagePushed"
        countUnit   = "days"
        countNumber = 7
      }
      action = { type = "expire" }
    }]
  })
}

resource "aws_sns_topic" "alerts" {
  name = "oxidepoc-${var.environment}-alerts"
}
