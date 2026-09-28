resource "aws_ecr_repository" "relayer" {
  name                 = local.name
  image_tag_mutability = "IMMUTABLE"
  encryption_configuration { encryption_type = "AES256" }
  image_scanning_configuration { scan_on_push = true }
}

resource "aws_cloudwatch_log_group" "relayer" {
  name              = "/oxide/relayer/${var.environment}/${var.relayer_id}"
  retention_in_days = var.log_retention_days
}
