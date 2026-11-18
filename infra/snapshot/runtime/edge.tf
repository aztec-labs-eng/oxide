# The public endpoint, as in infra/resolver/foundation/edge.tf: CloudFront with a WAF that limits the request rate and
# the body size, in front of an HTTPS origin. Both names fall under the account's *.<domain> certificate.
data "aws_ssm_parameter" "certificate_arn" { name = "${var.dns_parameter_prefix}/acm-certificate-arn" }
data "aws_ssm_parameter" "zone_id" { name = "${var.dns_parameter_prefix}/route53-zone-id" }
data "aws_ssm_parameter" "domain" { name = "${var.dns_parameter_prefix}/domain-name" }

locals {
  domain        = data.aws_ssm_parameter.domain.insecure_value
  zone_id       = data.aws_ssm_parameter.zone_id.insecure_value
  public_domain = "${var.host_label}.${local.domain}"
  origin_domain = "${var.host_label}-origin.${local.domain}"
}

# Any CloudFront distribution can reach the ALB, so the ALB forwards only requests with this distribution's secret header.
data "aws_ec2_managed_prefix_list" "cloudfront" { name = "com.amazonaws.global.cloudfront.origin-facing" }

resource "random_password" "origin_credential" {
  length  = 48
  special = false
}

resource "aws_security_group" "alb" {
  name_prefix = "${local.short}-alb-"
  vpc_id      = local.foundation.vpc_id
}
resource "aws_vpc_security_group_ingress_rule" "alb_from_cloudfront" {
  security_group_id = aws_security_group.alb.id
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}
resource "aws_vpc_security_group_egress_rule" "alb_to_host" {
  security_group_id            = aws_security_group.alb.id
  referenced_security_group_id = local.foundation.host_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
}
resource "aws_vpc_security_group_ingress_rule" "host_from_alb" {
  security_group_id            = local.foundation.host_security_group_id
  referenced_security_group_id = aws_security_group.alb.id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
}

resource "aws_lb" "origin" {
  name               = "${local.short}-origin"
  load_balancer_type = "application"
  internal           = false
  security_groups    = [aws_security_group.alb.id]
  subnets            = local.foundation.public_subnet_ids
  idle_timeout       = 120
}
resource "aws_lb_target_group" "snapshot" {
  name                 = "${local.short}-serve"
  port                 = 8080
  protocol             = "HTTP"
  target_type          = "instance"
  vpc_id               = local.foundation.vpc_id
  deregistration_delay = 30
  health_check {
    path                = "/status"
    matcher             = "200"
    healthy_threshold   = 2
    unhealthy_threshold = 2
    interval            = 15
    timeout             = 5
  }
}
resource "aws_lb_target_group_attachment" "snapshot" {
  target_group_arn = aws_lb_target_group.snapshot.arn
  target_id        = aws_instance.snapshot.id
  port             = 8080
}
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.origin.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = data.aws_ssm_parameter.certificate_arn.insecure_value
  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      status_code  = "403"
    }
  }
}
resource "aws_lb_listener_rule" "from_distribution" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 1
  condition {
    http_header {
      http_header_name = "X-Oxide-Origin"
      values           = [random_password.origin_credential.result]
    }
  }
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.snapshot.arn
  }
}
resource "aws_route53_record" "origin" {
  zone_id = local.zone_id
  name    = local.origin_domain
  type    = "A"
  alias {
    name                   = aws_lb.origin.dns_name
    zone_id                = aws_lb.origin.zone_id
    evaluate_target_health = false
  }
}

resource "aws_wafv2_web_acl" "edge" {
  name  = "${local.name}-edge"
  scope = "CLOUDFRONT"
  default_action {
    allow {}
  }
  association_config {
    request_body {
      cloudfront {
        default_size_inspection_limit = "KB_64"
      }
    }
  }
  rule {
    name     = "body-size"
    priority = 0
    action {
      block {}
    }
    statement {
      size_constraint_statement {
        comparison_operator = "GT"
        size                = var.max_body_bytes
        field_to_match {
          body {
            oversize_handling = "MATCH"
          }
        }
        text_transformation {
          priority = 0
          type     = "NONE"
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.name}-body-size"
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
  rule {
    name     = "aws-common"
    priority = 2
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
        # The node client batches calls into one request, so a body can exceed the rule's 8 KB.
        # The body-size rule caps it.
        rule_action_override {
          name = "SizeRestrictions_BODY"
          action_to_use {
            count {}
          }
        }
        # Clients outside a browser may send no User-Agent header.
        rule_action_override {
          name = "NoUserAgent_HEADER"
          action_to_use {
            count {}
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.name}-common"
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
# The service answers CORS itself, so the CORS request headers reach it.
resource "aws_cloudfront_origin_request_policy" "snapshot" {
  name = "${local.name}-origin"
  cookies_config { cookie_behavior = "none" }
  query_strings_config { query_string_behavior = "none" }
  headers_config {
    header_behavior = "whitelist"
    headers { items = ["Content-Type", "Origin", "Access-Control-Request-Method", "Access-Control-Request-Headers"] }
  }
}
resource "aws_cloudfront_distribution" "snapshot" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = "${local.name} snapshot service"
  aliases         = [local.public_domain]
  web_acl_id      = aws_wafv2_web_acl.edge.arn
  origin {
    domain_name = local.origin_domain
    origin_id   = "snapshot-alb"
    custom_header {
      name  = "X-Oxide-Origin"
      value = random_password.origin_credential.result
    }
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
      origin_read_timeout    = 60
    }
  }
  default_cache_behavior {
    target_origin_id         = "snapshot-alb"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    compress                 = true
    cache_policy_id          = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id = aws_cloudfront_origin_request_policy.snapshot.id
  }
  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }
  viewer_certificate {
    acm_certificate_arn      = data.aws_ssm_parameter.certificate_arn.insecure_value
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
  depends_on = [aws_route53_record.origin, aws_lb_listener_rule.from_distribution]
}
resource "aws_route53_record" "public" {
  for_each = toset(["A", "AAAA"])
  zone_id  = local.zone_id
  name     = local.public_domain
  type     = each.key
  alias {
    name                   = aws_cloudfront_distribution.snapshot.domain_name
    zone_id                = aws_cloudfront_distribution.snapshot.hosted_zone_id
    evaluate_target_health = false
  }
}
