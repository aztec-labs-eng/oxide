# The SIPA watcher was removed. Its runtime instance uses these objects until the runtime apply terminates it, and the
# foundation applies first, so the foundation forgets them instead of destroying them. After the runtime apply, run
# `corepack yarn deploy delete_retired_resolver_watcher ENVIRONMENT OPERATOR_ID` to delete them. It keeps the log group.

removed {
  from = aws_ebs_volume.watcher_index
  lifecycle { destroy = false }
}
removed {
  from = aws_security_group.watcher
  lifecycle { destroy = false }
}
removed {
  from = aws_iam_role.watcher
  lifecycle { destroy = false }
}
removed {
  from = aws_iam_role_policy_attachment.watcher_ssm
  lifecycle { destroy = false }
}
removed {
  from = aws_iam_instance_profile.watcher
  lifecycle { destroy = false }
}
removed {
  from = aws_cloudwatch_log_group.watcher
  lifecycle { destroy = false }
}

# The watcher's network rules and log subscription were for_each instances. A removed block cannot name an instance, so
# each one moves to its own address first.
moved {
  from = aws_vpc_security_group_egress_rule.https["watcher"]
  to   = aws_vpc_security_group_egress_rule.retired_watcher_https
}
removed {
  from = aws_vpc_security_group_egress_rule.retired_watcher_https
  lifecycle { destroy = false }
}
moved {
  from = aws_vpc_security_group_egress_rule.app_proxy["watcher"]
  to   = aws_vpc_security_group_egress_rule.retired_watcher_app_proxy
}
removed {
  from = aws_vpc_security_group_egress_rule.retired_watcher_app_proxy
  lifecycle { destroy = false }
}
moved {
  from = aws_vpc_security_group_ingress_rule.proxy_app["watcher"]
  to   = aws_vpc_security_group_ingress_rule.retired_watcher_proxy_app
}
removed {
  from = aws_vpc_security_group_ingress_rule.retired_watcher_proxy_app
  lifecycle { destroy = false }
}
moved {
  from = aws_vpc_security_group_egress_rule.otel_collector["watcher"]
  to   = aws_vpc_security_group_egress_rule.retired_watcher_otel_collector
}
removed {
  from = aws_vpc_security_group_egress_rule.retired_watcher_otel_collector
  lifecycle { destroy = false }
}
moved {
  from = aws_cloudwatch_log_subscription_filter.forwarder["watcher"]
  to   = aws_cloudwatch_log_subscription_filter.retired_watcher_forwarder
}
removed {
  from = aws_cloudwatch_log_subscription_filter.retired_watcher_forwarder
  lifecycle { destroy = false }
}
