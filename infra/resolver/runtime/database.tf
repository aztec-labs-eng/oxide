resource "aws_db_proxy" "resolver" {
  name                   = "${local.short}-proxy"
  engine_family          = "POSTGRESQL"
  role_arn               = aws_iam_role.db_proxy.arn
  vpc_subnet_ids         = local.foundation.data_subnet_ids
  vpc_security_group_ids = [local.foundation.proxy_security_group_id]
  require_tls            = true
  idle_client_timeout    = 1800
  auth {
    auth_scheme = "SECRETS"
    iam_auth    = "DISABLED"
    secret_arn  = local.foundation.secret_arns["db-app"]
  }
  depends_on = [aws_iam_role_policy.db_proxy_secret]
}
resource "aws_db_proxy_default_target_group" "resolver" {
  db_proxy_name = aws_db_proxy.resolver.name
  connection_pool_config {
    max_connections_percent = 80
  }
}
resource "aws_db_proxy_target" "resolver" {
  db_proxy_name          = aws_db_proxy.resolver.name
  target_group_name      = aws_db_proxy_default_target_group.resolver.name
  db_instance_identifier = local.foundation.db_identifier
}
