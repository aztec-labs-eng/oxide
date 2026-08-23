removed {
  from = aws_ssm_parameter.fleet_domain_name

  lifecycle {
    destroy = false
  }
}
