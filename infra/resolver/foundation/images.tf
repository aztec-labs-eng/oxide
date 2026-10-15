data "aws_ecr_repository" "resolver" {
  name = "oxide-resolver-${var.environment}"
}

removed {
  from = aws_ecr_repository.resolver

  lifecycle {
    destroy = false
  }
}

resource "aws_cloudwatch_log_group" "gateway" {
  name              = "/aws/lambda/${local.name}-gateway"
  retention_in_days = var.log_retention_days
}
resource "aws_cloudwatch_log_group" "authorizer" {
  name              = "/aws/lambda/${local.name}-origin-authorizer"
  retention_in_days = var.log_retention_days
}
resource "aws_cloudwatch_log_group" "watcher" {
  name              = "/oxide/resolver/${var.environment}/${var.operator_id}/watcher"
  retention_in_days = var.log_retention_days
}
resource "aws_cloudwatch_log_group" "bootstrap" {
  name              = "/oxide/resolver/${var.environment}/${var.operator_id}/bootstrap"
  retention_in_days = var.log_retention_days
}
resource "aws_cloudwatch_log_group" "api" {
  name              = "/aws/apigateway/${local.name}"
  retention_in_days = var.log_retention_days
}

resource "aws_cloudwatch_log_subscription_filter" "forwarder" {
  for_each = local.log_forwarder_arn == null ? {} : {
    gateway    = aws_cloudwatch_log_group.gateway.name
    authorizer = aws_cloudwatch_log_group.authorizer.name
    watcher    = aws_cloudwatch_log_group.watcher.name
    bootstrap  = aws_cloudwatch_log_group.bootstrap.name
    api        = aws_cloudwatch_log_group.api.name
  }
  name            = "oxide-log-forwarder"
  log_group_name  = each.value
  filter_pattern  = ""
  destination_arn = local.log_forwarder_arn
}
