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

resource "aws_cloudwatch_log_subscription_filter" "relayer" {
  count           = local.log_forwarder_arn == null ? 0 : 1
  name            = "oxide-log-forwarder"
  log_group_name  = aws_cloudwatch_log_group.relayer.name
  filter_pattern  = ""
  destination_arn = local.log_forwarder_arn
}
