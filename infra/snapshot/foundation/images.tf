# .github/workflows/snapshot-image.yml pushes v5-<commit> tags here.
resource "aws_ecr_repository" "snapshot" {
  name                 = local.name
  image_tag_mutability = "IMMUTABLE"
  encryption_configuration {
    encryption_type = "AES256"
  }
  image_scanning_configuration {
    scan_on_push = true
  }
  lifecycle { prevent_destroy = true }
}

resource "aws_cloudwatch_log_group" "snapshot" {
  name              = "/oxide/snapshot/${var.environment}"
  retention_in_days = var.log_retention_days
}
