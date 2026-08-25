locals {
  deploy_role_arn = "arn:aws:iam::${local.account_id}:role/oxide-deploy-${var.env_name}"
  effective_tee_fleet_container_insights = coalesce(
    var.tee_fleet_container_insights,
    var.environment_tier == "production",
  )
  effective_geo_blocked_countries = coalesce(
    var.geo_blocked_countries,
    var.environment_tier == "production" ? ["IR", "KP", "CU", "MM", "MT", "GB"] : [],
  )
}

data "external" "fleet_certificate" {
  count = var.certificate_primary_domain == "" ? 0 : 1
  program = [
    "bash",
    "${path.module}/../../../../../deploy/util/certificate-resolve.sh",
    var.env_name,
    var.certificate_primary_domain,
    jsonencode(var.certificate_subject_alternative_names),
  ]
}

data "aws_kms_alias" "oxide" { name = "alias/oxide-${var.env_name}" }
data "aws_vpc" "default" { default = true }

module "tee_host" {
  source = "../../../../modules/tee-host-role"
  name   = "tee-${var.env_name}"
}

module "tee_fleet" {
  source                = "../../../../modules/tee-fleet"
  env_name              = var.env_name
  account_id            = local.account_id
  region                = local.region
  kms_key_arn           = data.aws_kms_alias.oxide.target_key_arn
  vpc_id                = data.aws_vpc.default.id
  host_role_name        = module.tee_host.host_role_name
  deploy_role_arn       = local.deploy_role_arn
  container_insights    = local.effective_tee_fleet_container_insights
  geo_blocked_countries = local.effective_geo_blocked_countries
  force_destroy_bucket  = var.ephemeral
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name
  parameters = {
    "shared/tee-host/instance-profile-arn"     = { description = "TEE host instance profile.", value = module.tee_host.instance_profile_arn }
    "shared/tee-host/role-arn"                 = { description = "TEE host role.", value = module.tee_host.host_role_arn }
    "shared/fleet/eif-bucket"                  = { description = "EIF artifacts bucket.", value = module.tee_fleet.eif_bucket_id }
    "shared/fleet/ecs-cluster"                 = { description = "Fleet ECS cluster.", value = module.tee_fleet.ecs_cluster_name }
    "shared/fleet/cloudmap-namespace-id"       = { description = "Fleet Cloud Map namespace id.", value = module.tee_fleet.cloudmap_namespace_id }
    "shared/fleet/cloudmap-namespace-name"     = { description = "Fleet Cloud Map namespace name.", value = module.tee_fleet.cloudmap_namespace_name }
    "shared/fleet/alb-security-group-id"       = { description = "Fleet ALB security group.", value = module.tee_fleet.alb_security_group_id }
    "shared/fleet/domain-name"                 = { description = "Fleet DNS apex; empty enables HTTP only.", value = var.fleet_domain_name }
    "shared/fleet/certificate-arn"             = { description = "Exactly matched issued ACM certificate for the HTTPS listener.", value = var.certificate_primary_domain == "" ? "" : data.external.fleet_certificate[0].result.arn }
    "shared/fleet/router-security-group-id"    = { description = "Fleet router security group.", value = module.tee_fleet.router_security_group_id }
    "shared/fleet/router-task-role-arn"        = { description = "Router task role.", value = module.tee_fleet.router_task_role_arn }
    "shared/fleet/router-execution-role-arn"   = { description = "Router execution role.", value = module.tee_fleet.router_execution_role_arn }
    "shared/fleet/registrar-role-arn"          = { description = "Registrar role.", value = module.tee_fleet.registrar_role_arn }
    "shared/fleet/subnet-ids"                  = { description = "Fleet public subnets.", value = join(",", module.tee_fleet.subnet_ids) }
    "shared/fleet/private-subnet-ids"          = { description = "Fleet private subnets.", value = join(",", module.tee_fleet.private_subnet_ids) }
    "shared/fleet/registrar-security-group-id" = { description = "Registrar security group.", value = module.tee_fleet.registrar_security_group_id }
    "shared/fleet/host-security-group-id"      = { description = "Fleet host security group.", value = module.tee_fleet.host_security_group_id }
    "shared/fleet/nat-public-ip"               = { description = "Fleet NAT public IP.", value = module.tee_fleet.nat_public_ip }
    "shared/fleet/private-route-table-id"      = { description = "Fleet private route table; the world bootstrap adds the resolver-VPC peering return route.", value = module.tee_fleet.private_route_table_id }
    "shared/fleet/web-acl-arn"                 = { description = "Fleet Web ACL.", value = module.tee_fleet.web_acl_arn }
  }
}
