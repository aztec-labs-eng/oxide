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

resource "aws_sns_topic" "alerts" {
  name = "oxidepoc-${var.environment}-alerts"
}
