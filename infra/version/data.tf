# Shared substrate handles, written once by infra/bootstrap (modules/tee-fleet). Read as one page so
# the optional HTTPS handles can be absent without a failed read.
data "aws_ssm_parameters_by_path" "fleet" {
  path = "/oxide/${var.deployment_env}/shared/fleet"
}

data "aws_ssm_parameter" "tee_host_ami" {
  name = "/oxide/${var.deployment_env}/shared/tee-host/ami"
}

data "aws_ssm_parameter" "tee_host_instance_profile_arn" {
  name = "/oxide/${var.deployment_env}/shared/tee-host/instance-profile-arn"
}

data "aws_ssm_parameter" "otel_collector_endpoint" {
  name = "/oxide/${var.deployment_env}/shared/otel/collector-endpoint"
}

data "aws_region" "current" {}

locals {
  # The provider marks the page's values sensitive; the handles are resource ids, and a sensitive
  # value cannot drive `count`. A test mock returns them plain, hence the `try`.
  fleet_values = try(nonsensitive(data.aws_ssm_parameters_by_path.fleet.values), data.aws_ssm_parameters_by_path.fleet.values)
  fleet = zipmap(
    [for name in data.aws_ssm_parameters_by_path.fleet.names : basename(name)],
    local.fleet_values,
  )

  subnet_ids         = split(",", local.fleet["subnet-ids"])
  private_subnet_ids = split(",", local.fleet["private-subnet-ids"])

  certificate_arn = trimspace(lookup(local.fleet, "acm-certificate-arn", ""))
  hosted_zone_id  = trimspace(lookup(local.fleet, "route53-zone-id", ""))
  domain_name     = trimsuffix(trimspace(lookup(local.fleet, "domain-name", "")), ".")
  https_handles   = [local.certificate_arn, local.hosted_zone_id, local.domain_name]
  https           = alltrue([for h in local.https_handles : h != ""])
  https_partial   = !local.https && anytrue([for h in local.https_handles : h != ""])
}

data "aws_ecs_cluster" "fleet" {
  cluster_name = local.fleet["ecs-cluster"]
}

data "aws_subnet" "fleet" {
  id = local.subnet_ids[0]
}
