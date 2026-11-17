data "aws_ssm_parameter" "al2023_ami" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

locals {
  watcher_env = {
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT                = local.foundation.otel_metrics_endpoint_url
    OTEL_RESOURCE_ATTRIBUTES                           = "service.version=${local.service_version}"
    AWS_REGION                                         = var.aws_region
    LOG_JSON                                           = "1"
    OXIDE_RESOLVER_MODE                                = "watcher"
    OXIDE_RESOLVER_OPERATOR_ID                         = var.operator_id
    OXIDE_RESOLVER_DATA_DIR                            = "/var/lib/oxide-resolver"
    OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS               = var.name_registry_address
    OXIDE_RESOLVER_ADDRESS                             = var.resolver_address
    OXIDE_RESOLVER_DEPOSIT_SIPA_FACTORY_ADDRESS        = var.deposit_sipa_factory_address
    OXIDE_RESOLVER_OPERATION_EXECUTOR                  = var.operation_executor_address
    OXIDE_RESOLVER_BROADCASTER_ADDRESS                 = var.broadcaster_address
    OXIDE_RESOLVER_DEPOSIT_TOKENS                      = join(",", var.deposit_token_addresses)
    OXIDE_RESOLVER_DB_SCHEMA                           = var.db_schema
    OXIDE_RESOLVER_LOG_SCAN_WINDOW                     = tostring(var.watcher_log_scan_window)
    OXIDE_RESOLVER_SCAN_FLOOR_BLOCK                    = tostring(var.watcher_scan_floor_block)
    OXIDE_RESOLVER_POLL_INTERVAL_MS                    = tostring(var.watcher_poll_interval_ms)
    OXIDE_RESOLVER_SDN_URL_SSM_PARAMETER               = var.sdn_url_parameter
    OXIDE_RESOLVER_DB_URL_SECRET_ID                    = local.foundation.secret_arns["db-url"]
    OXIDE_RESOLVER_L1_RPC_URL_SECRET_ID                = local.foundation.secret_arns["l1-rpc-url"]
    OXIDE_RESOLVER_AZTEC_NODE_URL_SSM_PARAMETER        = var.aztec_node_url_parameter
    OXIDE_RESOLVER_AZTEC_NODE_API_KEY_SECRET_ID        = local.foundation.secret_arns["aztec-node-api-key"]
    OXIDE_RESOLVER_L2_ACCOUNT_SECRET_SECRET_ID         = local.foundation.secret_arns["l2-account-secret"]
    OXIDE_RESOLVER_L2_ACCOUNT_SECRET_SECRET_JSON_FIELD = "secret"
    OXIDE_RESOLVER_L2_ACCOUNT_SALT_SECRET_ID           = local.foundation.secret_arns["l2-account-salt"]
    OXIDE_RESOLVER_L2_ACCOUNT_SALT_SECRET_JSON_FIELD   = "salt"
  }
}
resource "aws_ssm_parameter" "watcher_release" {
  name = "/${local.name}/watcher-release"
  type = "String"
  value = jsonencode({
    image_uri = local.image_uri
    watcher_env = merge(
      local.watcher_env,
      length(var.deposit_subsidies) == 0 ? {} : {
        OXIDE_RESOLVER_DEPOSIT_SUBSIDIES = join(",", [for token, subsidy in var.deposit_subsidies : "${token}=${subsidy}"])
      },
      var.deployment_manifest_url == "" ? {} : {
        OXIDE_RESOLVER_DEPLOYMENT_MANIFEST_URL = var.deployment_manifest_url
      }
    )
  })
  description = "Nonsecret resolver watcher release; never put credentials in this parameter"
}
resource "aws_instance" "watcher" {
  ami                         = data.aws_ssm_parameter.al2023_ami.value
  instance_type               = var.watcher_instance_type
  subnet_id                   = local.foundation.watcher_subnet_id
  vpc_security_group_ids      = [local.foundation.watcher_security_group_id]
  iam_instance_profile        = local.foundation.watcher_instance_profile_name
  associate_public_ip_address = false
  user_data_replace_on_change = true
  user_data = templatefile("${path.module}/templates/watcher-user-data.sh.tftpl", {
    region       = var.aws_region
    volume_id    = replace(local.foundation.watcher_volume_id, "-", "")
    log_group    = local.foundation.log_groups.watcher
    bootstrap    = jsonencode({ region = var.aws_region, release_parameter = aws_ssm_parameter.watcher_release.name })
    prepare      = file("${path.module}/templates/watcher-prepare.mjs")
    probe_source = file("${path.module}/templates/watcher-probe.mjs")
    probe_config = jsonencode({ region = var.aws_region, environment = var.environment, operator_id = var.operator_id })
  })
  metadata_options { http_tokens = "required" }
  root_block_device {
    encrypted   = true
    volume_type = "gp3"
  }
  tags       = { Name = "${local.name}-watcher" }
  depends_on = [aws_iam_role_policy.watcher]
}
resource "aws_volume_attachment" "watcher_index" {
  device_name                    = "/dev/sdf"
  volume_id                      = local.foundation.watcher_volume_id
  instance_id                    = aws_instance.watcher.id
  stop_instance_before_detaching = true
}
