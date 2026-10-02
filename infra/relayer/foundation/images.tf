data "aws_ecr_repository" "relayer" {
  name = "oxide-relayer-${var.environment}"
}

removed {
  from = aws_ecr_repository.relayer

  lifecycle {
    destroy = false
  }
}

resource "aws_cloudwatch_log_group" "relayer" {
  name              = "/oxide/relayer/${var.environment}/${var.relayer_id}"
  retention_in_days = var.log_retention_days
}
