resource "aws_vpc" "relayer" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "${local.name}-vpc" }
}

resource "aws_internet_gateway" "relayer" {
  vpc_id = aws_vpc.relayer.id
  tags   = { Name = "${local.name}-igw" }
}

resource "aws_subnet" "public" {
  count                   = 2
  vpc_id                  = aws_vpc.relayer.id
  availability_zone       = var.availability_zones[count.index]
  cidr_block              = cidrsubnet(var.vpc_cidr, 2, count.index)
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-public-${count.index + 1}" }
}

resource "aws_subnet" "service" {
  count                   = 2
  vpc_id                  = aws_vpc.relayer.id
  availability_zone       = var.availability_zones[count.index]
  cidr_block              = cidrsubnet(var.vpc_cidr, 2, count.index + 2)
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-service-${count.index + 1}" }
}

resource "aws_eip" "nat" {
  domain = "vpc"
  tags   = { Name = "${local.name}-nat" }
}

resource "aws_nat_gateway" "relayer" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  depends_on    = [aws_internet_gateway.relayer]
  tags          = { Name = "${local.name}-nat" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.relayer.id
  tags   = { Name = "${local.name}-public" }
}
resource "aws_route" "public" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.relayer.id
}
resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table" "service" {
  vpc_id = aws_vpc.relayer.id
  tags   = { Name = "${local.name}-service" }
}
resource "aws_route" "service" {
  route_table_id         = aws_route_table.service.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.relayer.id
}
resource "aws_route_table_association" "service" {
  count          = 2
  subnet_id      = aws_subnet.service[count.index].id
  route_table_id = aws_route_table.service.id
}

resource "aws_security_group" "relayer" {
  name   = "${local.name}-host"
  vpc_id = aws_vpc.relayer.id
  dynamic "egress" {
    for_each = var.egress_tcp_ports
    content {
      from_port   = egress.value
      to_port     = egress.value
      protocol    = "tcp"
      cidr_blocks = ["0.0.0.0/0"]
    }
  }
  tags = { Name = "${local.name}-host" }
}
