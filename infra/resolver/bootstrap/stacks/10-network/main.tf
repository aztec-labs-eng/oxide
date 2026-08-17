locals {
  name_prefix = "resolver-${var.env_name}"
}

# One VPC for the whole resolver: the gateway's Lambda ENIs and the stores in the private subnets,
# the service host in a public one. Nothing here peers to anything — the host moved in, so the two
# halves of the resolver reach each other over internal wiring.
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
