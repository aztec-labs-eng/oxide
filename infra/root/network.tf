locals {
  network_catalog = jsondecode(file("${path.module}/env.json"))
  network_config  = local.network_catalog.networks[local.env.networkId]
  network_owner   = var.environment == local.network_config.ownerEnvironment
  environments    = local.network_config.environments
  azs             = local.network_config.availabilityZones
  tiers           = ["public", "service", "data", "host"]
  planned_subnets = {
    for item in flatten([
      for environment, facts in local.environments : [
        for tier_index, tier in local.tiers : [
          for az_index, az in local.azs : {
            key         = "${environment}-${tier}-${az_index}"
            environment = environment
            tier        = tier
            az          = az
            cidr        = cidrsubnet(facts.cidr, 4, tier_index * 2 + az_index)
          }
        ]
      ]
    ]) : item.key => item
  }
  subnets          = local.network_owner ? local.planned_subnets : {}
  endpoint_sources = { for key, subnet in local.subnets : key => subnet if contains(["service", "host"], subnet.tier) }
}

resource "terraform_data" "network_guard" {
  input = local.env.networkId
  lifecycle {
    precondition {
      condition     = data.aws_caller_identity.current.account_id == local.network_config.accountId && local.env.region == local.network_config.region
      error_message = "The environment must use the network account and Region."
    }
    precondition {
      condition = (
        contains(keys(local.environments), local.network_config.ownerEnvironment) &&
        contains(keys(local.environments), var.environment) &&
        length(local.azs) == 2 && length(distinct(local.azs)) == 2 && alltrue([
          for environment, facts in local.environments :
          local.network_catalog.environments[environment].networkId == local.env.networkId &&
          local.network_catalog.environments[environment].accountId == local.network_config.accountId &&
          local.network_catalog.environments[environment].region == local.network_config.region &&
          try(tonumber(split("/", facts.cidr)[1]), 0) == 20
        ])
      )
      error_message = "Network environments must match their account, Region, network ID, and /20 subnet allocation."
    }
    precondition {
      condition = (
        length([for id, facts in local.network_catalog.networks : id if facts.accountId == local.network_config.accountId && facts.region == local.network_config.region]) == 1 &&
        sort(keys(local.environments)) == sort([for environment, facts in local.network_catalog.environments : environment if facts.networkId == local.env.networkId])
      )
      error_message = "Define exactly one network per account/Region and allocate every linked environment in it."
    }
  }
}

resource "aws_vpc" "shared" {
  count                = local.network_owner ? 1 : 0
  cidr_block           = local.network_config.vpcCidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "oxide-${local.env.networkId}" }
}

resource "aws_internet_gateway" "shared" {
  count  = local.network_owner ? 1 : 0
  vpc_id = aws_vpc.shared[0].id
  tags   = { Name = "oxide-${local.env.networkId}" }
}

resource "aws_subnet" "environment" {
  for_each                = local.subnets
  vpc_id                  = aws_vpc.shared[0].id
  availability_zone       = each.value.az
  cidr_block              = each.value.cidr
  map_public_ip_on_launch = false
  tags = {
    Name        = "oxide-${each.key}"
    Environment = each.value.environment
    Tier        = each.value.tier
  }
}

# The NAT and interface endpoints belong to the network, not to a deployment unit.
resource "aws_subnet" "egress" {
  count                   = local.network_owner ? 1 : 0
  vpc_id                  = aws_vpc.shared[0].id
  availability_zone       = local.azs[0]
  cidr_block              = cidrsubnet(local.network_config.sharedCidr, 4, 0)
  map_public_ip_on_launch = false
  tags                    = { Name = "oxide-${local.env.networkId}-egress" }
}

resource "aws_subnet" "endpoint" {
  count                   = local.network_owner ? 2 : 0
  vpc_id                  = aws_vpc.shared[0].id
  availability_zone       = local.azs[count.index]
  cidr_block              = cidrsubnet(local.network_config.sharedCidr, 4, count.index + 1)
  map_public_ip_on_launch = false
  tags                    = { Name = "oxide-${local.env.networkId}-endpoint-${count.index + 1}" }
}

resource "aws_route_table" "public" {
  count  = local.network_owner ? 1 : 0
  vpc_id = aws_vpc.shared[0].id
  tags   = { Name = "oxide-${local.env.networkId}-public" }
}

resource "aws_route" "public" {
  count                  = local.network_owner ? 1 : 0
  route_table_id         = aws_route_table.public[0].id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.shared[0].id
}

resource "aws_route_table_association" "egress" {
  count          = local.network_owner ? 1 : 0
  subnet_id      = aws_subnet.egress[0].id
  route_table_id = aws_route_table.public[0].id
}

resource "aws_route_table_association" "public" {
  for_each       = { for key, subnet in local.subnets : key => subnet if subnet.tier == "public" }
  subnet_id      = aws_subnet.environment[each.key].id
  route_table_id = aws_route_table.public[0].id
}

resource "aws_eip" "nat" {
  count  = local.network_owner ? 1 : 0
  domain = "vpc"
  tags   = { Name = "oxide-${local.env.networkId}-nat" }
}

resource "aws_nat_gateway" "shared" {
  count         = local.network_owner ? 1 : 0
  allocation_id = aws_eip.nat[0].id
  subnet_id     = aws_subnet.egress[0].id
  depends_on    = [aws_internet_gateway.shared]
  tags          = { Name = "oxide-${local.env.networkId}-nat" }
}

resource "aws_route_table" "service" {
  for_each = local.network_owner ? local.environments : {}
  vpc_id   = aws_vpc.shared[0].id
  tags     = { Name = "oxide-${each.key}-service" }
}

resource "aws_route" "service" {
  for_each               = local.network_owner ? local.environments : {}
  route_table_id         = aws_route_table.service[each.key].id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.shared[0].id
}

resource "aws_route_table" "data" {
  for_each = local.network_owner ? local.environments : {}
  vpc_id   = aws_vpc.shared[0].id
  tags     = { Name = "oxide-${each.key}-data" }
}

resource "aws_route_table" "host" {
  for_each = local.network_owner ? local.environments : {}
  vpc_id   = aws_vpc.shared[0].id
  tags     = { Name = "oxide-${each.key}-host" }
}

resource "aws_route_table" "endpoint" {
  count  = local.network_owner ? 1 : 0
  vpc_id = aws_vpc.shared[0].id
  tags   = { Name = "oxide-${local.env.networkId}-endpoint" }
}

resource "aws_route_table_association" "private" {
  for_each  = { for key, subnet in local.subnets : key => subnet if subnet.tier != "public" }
  subnet_id = aws_subnet.environment[each.key].id
  route_table_id = (
    each.value.tier == "service" ? aws_route_table.service[each.value.environment].id :
    each.value.tier == "data" ? aws_route_table.data[each.value.environment].id :
    aws_route_table.host[each.value.environment].id
  )
}

resource "aws_route_table_association" "endpoint" {
  count          = local.network_owner ? 2 : 0
  subnet_id      = aws_subnet.endpoint[count.index].id
  route_table_id = aws_route_table.endpoint[0].id
}

resource "aws_vpc_endpoint" "s3" {
  count             = local.network_owner ? 1 : 0
  vpc_id            = aws_vpc.shared[0].id
  service_name      = "com.amazonaws.${local.network_config.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = concat([for rt in aws_route_table.service : rt.id], [for rt in aws_route_table.host : rt.id])
  tags              = { Name = "oxide-${local.env.networkId}-s3" }
}

resource "aws_vpc_endpoint" "dynamodb" {
  count             = local.network_owner ? 1 : 0
  vpc_id            = aws_vpc.shared[0].id
  service_name      = "com.amazonaws.${local.network_config.region}.dynamodb"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [for rt in aws_route_table.service : rt.id]
  tags              = { Name = "oxide-${local.env.networkId}-dynamodb" }
}

resource "aws_security_group" "endpoint" {
  count       = local.network_owner ? 1 : 0
  name_prefix = "oxide-${local.env.networkId}-endpoint-"
  vpc_id      = aws_vpc.shared[0].id
  tags        = { Name = "oxide-${local.env.networkId}-endpoint" }
}

resource "aws_vpc_security_group_ingress_rule" "endpoint_clients" {
  for_each          = local.endpoint_sources
  security_group_id = aws_security_group.endpoint[0].id
  cidr_ipv4         = each.value.cidr
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  description       = "${each.value.environment} ${each.value.tier} HTTPS clients"
}

resource "aws_vpc_endpoint" "interface" {
  for_each            = local.network_owner ? toset(["ssm", "ssmmessages", "ec2messages", "logs", "autoscaling", "ec2", "sqs", "secretsmanager", "ecr.api", "ecr.dkr"]) : toset([])
  vpc_id              = aws_vpc.shared[0].id
  service_name        = "com.amazonaws.${local.network_config.region}.${each.value}"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.endpoint[*].id
  security_group_ids  = [aws_security_group.endpoint[0].id]
  private_dns_enabled = true
  tags                = { Name = "oxide-${local.env.networkId}-${replace(each.value, ".", "-")}" }
}

locals {
  environment_outputs = local.network_owner ? {
    for environment, facts in local.environments : environment => {
      environment                = environment
      account_id                 = local.network_config.accountId
      region                     = local.network_config.region
      network_id                 = local.env.networkId
      vpc_id                     = aws_vpc.shared[0].id
      public_subnet_ids          = [for index in range(2) : aws_subnet.environment["${environment}-public-${index}"].id]
      service_subnet_ids         = [for index in range(2) : aws_subnet.environment["${environment}-service-${index}"].id]
      data_subnet_ids            = [for index in range(2) : aws_subnet.environment["${environment}-data-${index}"].id]
      host_subnet_ids            = [for index in range(2) : aws_subnet.environment["${environment}-host-${index}"].id]
      endpoint_security_group_id = aws_security_group.endpoint[0].id
    }
  } : {}
}

resource "aws_ssm_parameter" "environment" {
  for_each = local.network_owner ? local.environments : {}
  name     = "/oxide/${each.key}/shared/network"
  type     = "String"
  value    = jsonencode(local.environment_outputs[each.key])
  tags     = { Environment = each.key }
  depends_on = [
    aws_route_table_association.private,
    aws_route_table_association.public,
    aws_vpc_endpoint.s3,
    aws_vpc_endpoint.dynamodb,
    aws_vpc_endpoint.interface,
  ]
}
