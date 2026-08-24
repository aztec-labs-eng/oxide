locals {
  name_prefix = "resolver-${var.env_name}"
}

module "vpc" {
  source     = "../../../../modules/vpc"
  name       = local.name_prefix
  cidr_block = var.vpc_cidr
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name
  parameters = {
    "resolver/vpc-id"                 = { description = "App VPC id.", value = module.vpc.vpc_id }
    "resolver/vpc-cidr"               = { description = "App VPC CIDR.", value = module.vpc.cidr_block }
    "resolver/private-subnet-ids"     = { description = "App private subnets.", value = join(",", module.vpc.private_subnet_ids) }
    "resolver/public-subnet-ids"      = { description = "App public subnets. The service host runs in the first.", value = join(",", module.vpc.public_subnet_ids) }
    "resolver/private-route-table-id" = { description = "App private route table.", value = module.vpc.private_route_table_id }
    "resolver/public-route-table-id"  = { description = "App public route table.", value = module.vpc.public_route_table_id }
  }
}

output "vpc_id" {
  value = module.vpc.vpc_id
}

output "private_subnet_ids" {
  value = module.vpc.private_subnet_ids
}

output "public_subnet_ids" {
  value = module.vpc.public_subnet_ids
}
