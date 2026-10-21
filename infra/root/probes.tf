# The image repository of the scheduled probes. The infra/probes root deploys the probe tasks.
resource "aws_ecr_repository" "probes" {
  name                 = "oxide-probes-${var.environment}"
  image_tag_mutability = "IMMUTABLE"

  encryption_configuration {
    encryption_type = "AES256"
  }
  image_scanning_configuration {
    scan_on_push = true
  }
}
