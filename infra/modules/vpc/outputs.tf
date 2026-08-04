output "vpc_id" {
  description = "VPC ID."
  value       = aws_vpc.this.id
}

output "cidr_block" {
  description = "VPC CIDR. Peers add this to their route tables."
  value       = aws_vpc.this.cidr_block
}

output "public_subnet_ids" {
  description = "Public subnet IDs (NAT gateway lives in the first)."
  value       = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  description = "Private subnet IDs. RDS, RDS Proxy, ElastiCache, and the gateway's Lambda ENIs live here."
  value       = aws_subnet.private[*].id
}

output "private_route_table_id" {
  description = "Private route table. A VPC peering route to the peer's CIDR is added here."
  value       = aws_route_table.private.id
}

output "nat_public_ip" {
  description = "NAT gateway's public IP — the source address of every outbound call from the private subnets."
  value       = aws_eip.nat.public_ip
}
