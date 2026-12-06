data "aws_ecr_repository" "snapshot" {
  name = local.name
}

resource "aws_cloudwatch_log_group" "snapshot" {
  name              = "/oxide/snapshot/${var.environment}"
  retention_in_days = var.log_retention_days
}
