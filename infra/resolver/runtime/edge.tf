# The API, its authorizer, stage, domains, certificates, WAF and CloudFront distribution are in the foundation.
resource "aws_apigatewayv2_integration" "gateway" {
  api_id                 = local.foundation.api_id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_alias.gateway.invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = var.api_integration_timeout_ms
}
resource "aws_apigatewayv2_route" "resolver" {
  for_each           = toset(["GET /{sender}/{data}", "POST /", "GET /health"])
  api_id             = local.foundation.api_id
  route_key          = each.value
  target             = "integrations/${aws_apigatewayv2_integration.gateway.id}"
  authorization_type = "CUSTOM"
  authorizer_id      = local.foundation.authorizer_id
}
resource "aws_lambda_permission" "gateway" {
  statement_id  = "AllowResolverApi"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.gateway.function_name
  qualifier     = aws_lambda_alias.gateway.name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${local.foundation.api_execution_arn}/*/*"
}
