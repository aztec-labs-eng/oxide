locals {
  hosts = { for id, object in data.aws_s3_object.host : id => jsondecode(base64decode(object.body_base64)) }
  # Without an explicit maximum, each pool keeps one host of headroom above its desired count.
  max_size = coalesce(var.max_size, var.desired_capacity + 1)
}

data "aws_s3_object" "host" {
  for_each      = var.hosts
  bucket        = var.catalog_bucket
  key           = each.value.ref.path
  download_body = true

  lifecycle {
    postcondition {
      condition     = sha256(base64decode(self.body_base64)) == each.value.ref.sha256
      error_message = "The host release bytes differ from the selected SHA256."
    }
  }
}

data "terraform_remote_state" "platform" {
  backend = "s3"
  config = {
    bucket = var.platform_state_bucket
    key    = "tee/${var.environment}/${var.fleet_id}/platform/terraform.tfstate"
    region = var.aws_region
  }
}

resource "terraform_data" "release_gate" {
  for_each = var.hosts
  input    = each.value.ref.sha256
  lifecycle {
    precondition {
      condition     = data.terraform_remote_state.platform.outputs.fleet_id == var.fleet_id
      error_message = "Host fleet ID differs from platform state."
    }
    precondition {
      condition = try(
        local.hosts[each.key].environment == var.environment &&
        local.hosts[each.key].hostReleaseId == each.key &&
        local.hosts[each.key].eif.path == "${var.catalog_prefix}artifacts/host/eif/${local.hosts[each.key].eif.sha256}/oxide.eif" &&
        local.hosts[each.key].hostRuntimeBundle.path == "${var.catalog_prefix}artifacts/host/runtime/${local.hosts[each.key].hostRuntimeBundle.sha256}/host-runtime.tar.gz" &&
        local.hosts[each.key].proxyBundle.path == "${var.catalog_prefix}artifacts/host/proxy/${local.hosts[each.key].proxyBundle.sha256}/proxy.bundle" &&
        can(regex("^[a-fA-F0-9]{96}$", local.hosts[each.key].measurements.PCR0)) &&
        can(regex("^[a-fA-F0-9]{96}$", local.hosts[each.key].measurements.PCR1)) &&
      can(regex("^[a-fA-F0-9]{96}$", local.hosts[each.key].measurements.PCR2)), false)
      error_message = "Host release identity, artifacts, or measurements are invalid."
    }
  }
}

module "host_pool" {
  for_each = var.hosts
  source   = "../modules/tee_host_pool"

  name              = local.short
  fleet_id          = var.fleet_id
  environment       = var.environment
  subnet_ids        = data.terraform_remote_state.platform.outputs.host_subnet_ids
  security_group_id = data.terraform_remote_state.platform.outputs.host_security_group_id
  host_proxy_port   = data.terraform_remote_state.platform.outputs.host_proxy_port
  log_forwarder_arn = try(data.terraform_remote_state.platform.outputs.log_forwarder_arn, null)
  alarm_topic_arn   = var.alarm_topic_arn
  release = {
    id             = each.key
    bucket         = var.catalog_bucket
    catalog_prefix = var.catalog_prefix
    host_ref       = each.value.ref
    host           = local.hosts[each.key]
    ami_id         = each.value.ami_id
  }
  instance_type        = var.instance_type
  enclave_cpu_count    = var.enclave_cpu_count
  enclave_memory_mib   = var.enclave_memory_mib
  artifact_kms_key_arn = var.artifact_kms_key_arn
  desired_capacity     = var.desired_capacity
  max_size             = local.max_size
  depends_on           = [terraform_data.release_gate]
}
