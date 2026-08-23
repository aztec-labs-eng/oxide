# Fleet runtime configuration is published by infra/oxide/bootstrap, the one state that publishes every
# /oxide/<env>/shared/fleet/* handle. This account root owns only the hosted zone, certificate and validation
# records, and exposes their values as Terraform outputs.
#
# Both states previously tracked the same domain-name parameter. Forget this address without deleting the
# underlying parameter: the bootstrap state already owns that object. The two obsolete, account-only handles
# (acm-certificate-arn and route53-zone-id) are deliberately absent and will be deleted on the migration apply.
removed {
  from = aws_ssm_parameter.fleet_domain_name

  lifecycle {
    destroy = false
  }
}
