resource "random_password" "origin_credential" {
  length  = 48
  special = false
}
data "archive_file" "authorizer" {
  type        = "zip"
  source_file = "${path.module}/templates/origin-authorizer.mjs"
  output_path = "${path.module}/.origin-authorizer.zip"
}
resource "aws_lambda_function" "origin_authorizer" {
  function_name    = "${local.short}-origin-authorizer"
  role             = aws_iam_role.origin_authorizer.arn
  runtime          = "nodejs24.x"
  handler          = "origin-authorizer.handler"
  filename         = data.archive_file.authorizer.output_path
  source_code_hash = data.archive_file.authorizer.output_base64sha256
  timeout          = 3
  environment {
    variables = { ORIGIN_CREDENTIAL = random_password.origin_credential.result }
  }
  depends_on = [aws_iam_role_policy_attachment.origin_authorizer_logs]
}

resource "aws_apigatewayv2_api" "resolver" {
  name                         = local.name
  protocol_type                = "HTTP"
  disable_execute_api_endpoint = true
  cors_configuration {
    allow_origins = ["*"]
    allow_methods = ["GET", "POST", "OPTIONS"]
    allow_headers = ["content-type"]
    max_age       = 300
  }
}
resource "aws_apigatewayv2_authorizer" "origin" {
  api_id                            = aws_apigatewayv2_api.resolver.id
  name                              = "cloudfront-origin"
  authorizer_type                   = "REQUEST"
  authorizer_uri                    = aws_lambda_function.origin_authorizer.invoke_arn
  authorizer_payload_format_version = "2.0"
  enable_simple_responses           = true
  authorizer_result_ttl_in_seconds  = 300
  identity_sources                  = ["$request.header.X-Oxide-Origin"]
}
resource "aws_lambda_permission" "origin_authorizer" {
  statement_id  = "AllowApiGatewayAuthorizer"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.origin_authorizer.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.resolver.execution_arn}/authorizers/${aws_apigatewayv2_authorizer.origin.id}"
}
resource "aws_apigatewayv2_integration" "gateway" {
  api_id                 = aws_apigatewayv2_api.resolver.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_alias.gateway.invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = var.api_integration_timeout_ms
}
resource "aws_apigatewayv2_route" "resolver" {
  for_each           = toset(["GET /{sender}/{data}", "POST /", "GET /health"])
  api_id             = aws_apigatewayv2_api.resolver.id
  route_key          = each.value
  target             = "integrations/${aws_apigatewayv2_integration.gateway.id}"
  authorization_type = "CUSTOM"
  authorizer_id      = aws_apigatewayv2_authorizer.origin.id
}
resource "aws_lambda_permission" "gateway" {
  statement_id  = "AllowResolverApi"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.gateway.function_name
  qualifier     = aws_lambda_alias.gateway.name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.resolver.execution_arn}/*/*"
}
resource "aws_apigatewayv2_stage" "live" {
  api_id      = aws_apigatewayv2_api.resolver.id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit = var.api_burst_limit
    throttling_rate_limit  = var.api_rate_limit
  }
  access_log_settings {
    destination_arn = local.foundation.log_group_arns.api
    format          = jsonencode({ requestId = "$context.requestId", status = "$context.status", routeKey = "$context.routeKey", integrationError = "$context.integrationErrorMessage", responseLatency = "$context.responseLatency" })
  }
  depends_on = [aws_apigatewayv2_route.resolver]
}
resource "aws_acm_certificate" "origin" {
  domain_name       = var.origin_domain
  validation_method = "DNS"
  lifecycle { create_before_destroy = true }
}
resource "aws_route53_record" "origin_validation" {
  for_each        = { for dvo in aws_acm_certificate.origin.domain_validation_options : dvo.domain_name => dvo }
  zone_id         = var.zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  ttl             = 60
  records         = [each.value.resource_record_value]
  allow_overwrite = true
}
resource "aws_acm_certificate_validation" "origin" {
  certificate_arn         = aws_acm_certificate.origin.arn
  validation_record_fqdns = [for record in aws_route53_record.origin_validation : record.fqdn]
}
resource "aws_apigatewayv2_domain_name" "origin" {
  domain_name = var.origin_domain
  domain_name_configuration {
    certificate_arn = aws_acm_certificate_validation.origin.certificate_arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }
}
resource "aws_apigatewayv2_api_mapping" "origin" {
  api_id      = aws_apigatewayv2_api.resolver.id
  domain_name = aws_apigatewayv2_domain_name.origin.id
  stage       = aws_apigatewayv2_stage.live.id
}
resource "aws_route53_record" "origin" {
  zone_id = var.zone_id
  name    = var.origin_domain
  type    = "A"
  alias {
    name                   = aws_apigatewayv2_domain_name.origin.domain_name_configuration[0].target_domain_name
    zone_id                = aws_apigatewayv2_domain_name.origin.domain_name_configuration[0].hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_acm_certificate" "viewer" {
  provider          = aws.use1
  domain_name       = var.public_domain
  validation_method = "DNS"
  lifecycle { create_before_destroy = true }
}
resource "aws_route53_record" "viewer_validation" {
  for_each        = { for dvo in aws_acm_certificate.viewer.domain_validation_options : dvo.domain_name => dvo }
  zone_id         = var.zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  ttl             = 60
  records         = [each.value.resource_record_value]
  allow_overwrite = true
}
resource "aws_acm_certificate_validation" "viewer" {
  provider                = aws.use1
  certificate_arn         = aws_acm_certificate.viewer.arn
  validation_record_fqdns = [for record in aws_route53_record.viewer_validation : record.fqdn]
}

resource "aws_wafv2_web_acl" "edge" {
  provider = aws.use1
  name     = "${local.name}-edge"
  scope    = "CLOUDFRONT"
  default_action {
    allow {}
  }
  rule {
    name     = "aws-common"
    priority = 0
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.name}-common"
      sampled_requests_enabled   = true
    }
  }
  rule {
    name     = "ip-rate"
    priority = 1
    action {
      block {}
    }
    statement {
      rate_based_statement {
        aggregate_key_type = "IP"
        limit              = var.waf_ip_rate_limit
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.name}-ip-rate"
      sampled_requests_enabled   = true
    }
  }
  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${local.name}-edge"
    sampled_requests_enabled   = true
  }
}
data "aws_cloudfront_cache_policy" "disabled" { name = "Managed-CachingDisabled" }
resource "aws_cloudfront_origin_request_policy" "resolver" {
  name = "${local.name}-origin"
  cookies_config { cookie_behavior = "none" }
  query_strings_config { query_string_behavior = "all" }
  headers_config {
    header_behavior = "whitelist"
    headers { items = ["CloudFront-Viewer-Address", "Content-Type"] }
  }
}
resource "aws_cloudfront_distribution" "resolver" {
  enabled         = true
  is_ipv6_enabled = true
  aliases         = [var.public_domain]
  web_acl_id      = aws_wafv2_web_acl.edge.arn
  origin {
    domain_name = var.origin_domain
    origin_id   = "resolver-api"
    custom_header {
      name  = "X-Oxide-Origin"
      value = random_password.origin_credential.result
    }
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }
  default_cache_behavior {
    target_origin_id         = "resolver-api"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    compress                 = true
    cache_policy_id          = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id = aws_cloudfront_origin_request_policy.resolver.id
  }
  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }
  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.viewer.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
  depends_on = [aws_route53_record.origin, aws_apigatewayv2_api_mapping.origin]
}
resource "aws_route53_record" "public_a" {
  zone_id = var.zone_id
  name    = var.public_domain
  type    = "A"
  alias {
    name                   = aws_cloudfront_distribution.resolver.domain_name
    zone_id                = aws_cloudfront_distribution.resolver.hosted_zone_id
    evaluate_target_health = false
  }
}
resource "aws_route53_record" "public_aaaa" {
  zone_id = var.zone_id
  name    = var.public_domain
  type    = "AAAA"
  alias {
    name                   = aws_cloudfront_distribution.resolver.domain_name
    zone_id                = aws_cloudfront_distribution.resolver.hosted_zone_id
    evaluate_target_health = false
  }
}
