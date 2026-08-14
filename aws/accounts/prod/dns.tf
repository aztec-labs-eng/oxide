resource "aws_route53_record" "staging_ns" {
  count = length(var.staging_name_servers) > 0 ? 1 : 0

  zone_id = aws_route53_zone.oxide_zkmoney.zone_id
  name    = "staging"
  type    = "NS"
  ttl     = 300
  records = var.staging_name_servers
}
