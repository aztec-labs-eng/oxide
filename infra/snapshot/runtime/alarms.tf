locals {
  alarm_actions = var.alarm_topic_arn == null ? [] : [var.alarm_topic_arn]
  dimensions    = { Environment = var.environment, RollupVersion = var.rollup_version }
}

resource "aws_cloudwatch_metric_alarm" "instance" {
  alarm_name          = "${local.name}-instance-status"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed"
  dimensions          = { InstanceId = aws_instance.snapshot.id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_description   = "An EC2 status check of the snapshot host failed. The service-unhealthy alarm detects a stopped host."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "service" {
  alarm_name          = "${local.name}-service-unhealthy"
  namespace           = "Oxide/Snapshot"
  metric_name         = "ServiceHealthy"
  dimensions          = local.dimensions
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_description   = "The snapshot container is not running, its volume is not mounted, or its /status is not 200. It stays on during a first serve of an archive without world_state/, until that serve builds the trees."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "endpoint" {
  alarm_name          = "${local.name}-endpoint-unhealthy"
  namespace           = "Oxide/Snapshot"
  metric_name         = "EndpointHealthy"
  dimensions          = local.dimensions
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_description   = "Through the public URL, aztec_getNodeInfo failed, or aztec_getBlockNumber failed or did not return the pinned block."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "disk_free" {
  alarm_name          = "${local.name}-disk-low"
  namespace           = "Oxide/Snapshot"
  metric_name         = "DiskFreeBytes"
  dimensions          = local.dimensions
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.disk_free_alarm_gb * 1024 * 1024 * 1024
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_description   = "Free space on the state volume is below the threshold. The probe sends no value while the volume is unmounted, which service-unhealthy reports."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "target_5xx" {
  alarm_name          = "${local.name}-server-errors"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = { LoadBalancer = aws_lb.origin.arn_suffix, TargetGroup = aws_lb_target_group.snapshot.arn_suffix }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.target_5xx_alarm_count
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# CloudFront and CLOUDFRONT-scope WAF metrics exist only in us-east-1, the region of this stack (see var.aws_region).
# The wallet caps a request body at 60,000 bytes, below the body-size rule, so any block of that rule is a signal.
locals {
  # Indexed by rule name, so a renamed or removed rule fails the plan.
  waf_rule_metrics = { for r in aws_wafv2_web_acl.edge.rule : r.name => r.visibility_config[0].metric_name }
  waf_blocked_rules = {
    body-size = { threshold = 0, rule = local.waf_rule_metrics["body-size"], description = "The body-size rule blocked a request. The wallet caps bodies below the limit, so find the client that sends an oversize body." }
    ip-rate   = { threshold = var.waf_ip_rate_alarm_count, rule = local.waf_rule_metrics["ip-rate"], description = "The ip-rate rule blocked many requests. Check the sampled requests of the web ACL for a client over the rate limit." }
    common    = { threshold = var.waf_common_alarm_count, rule = local.waf_rule_metrics["aws-common"], description = "The aws-common managed rule group blocked many requests. Check the sampled requests of the web ACL for a legitimate call that a rule rejects." }
  }
}
resource "aws_cloudwatch_metric_alarm" "waf_blocked" {
  for_each            = local.waf_blocked_rules
  alarm_name          = "${local.name}-waf-blocked-${each.key}"
  namespace           = "AWS/WAFV2"
  metric_name         = "BlockedRequests"
  dimensions          = { WebACL = aws_wafv2_web_acl.edge.name, Rule = each.value.rule }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = each.value.threshold
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_description   = each.value.description
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
# Minutes with a 5xx, not the rate over 5 minutes: the Route 53 checks dilute the rate, so one user whose reads time
# out stays under any useful percentage. The product of the two 1-minute values is that minute's error count.
resource "aws_cloudwatch_metric_alarm" "cloudfront_5xx" {
  alarm_name          = "${local.name}-cloudfront-errors"
  evaluation_periods  = 15
  datapoints_to_alarm = var.cloudfront_5xx_alarm_minutes
  threshold           = 0.5
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_description   = "CloudFront returned 5xx responses in several of the last 15 minutes. A 504 means the origin did not answer within the 60 s read timeout. Check the service-unhealthy alarm and the ALB."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
  metric_query {
    id          = "errors"
    expression  = "requests * rate / 100"
    label       = "5xx responses"
    return_data = true
  }
  metric_query {
    id = "requests"
    metric {
      namespace   = "AWS/CloudFront"
      metric_name = "Requests"
      dimensions  = { DistributionId = aws_cloudfront_distribution.snapshot.id, Region = "Global" }
      stat        = "Sum"
      period      = 60
    }
  }
  metric_query {
    id = "rate"
    metric {
      namespace   = "AWS/CloudFront"
      metric_name = "5xxErrorRate"
      dimensions  = { DistributionId = aws_cloudfront_distribution.snapshot.id, Region = "Global" }
      stat        = "Average"
      period      = 60
    }
  }
}
resource "aws_cloudwatch_metric_alarm" "elb_5xx" {
  alarm_name          = "${local.name}-alb-errors"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_ELB_5XX_Count"
  dimensions          = { LoadBalancer = aws_lb.origin.arn_suffix }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 2
  threshold           = var.elb_5xx_alarm_count
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_description   = "The ALB generated 5xx responses in two periods in a row, for example 502 or 503, because the host refused or dropped connections. A restart on deploy gives one period of them. The server-errors alarm counts errors from the service."
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# An outside probe: Route 53 health checkers in several regions fetch /status through CloudFront.
resource "aws_route53_health_check" "public" {
  fqdn              = local.public_domain
  type              = "HTTPS"
  port              = 443
  resource_path     = "/status"
  enable_sni        = true
  request_interval  = 30
  failure_threshold = 3
  tags              = { Name = "${local.name}-public" }
}
resource "aws_cloudwatch_metric_alarm" "public" {
  alarm_name          = "${local.name}-public-unreachable"
  namespace           = "AWS/Route53"
  metric_name         = "HealthCheckStatus"
  dimensions          = { HealthCheckId = aws_route53_health_check.public.id }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
