locals {
  local_locks    = { for id in var.enclave_ids : id => jsondecode(file("${path.module}/locks/${id}.json")) }
  remote_locks   = { for id, object in data.aws_s3_object.lock : id => jsondecode(base64decode(object.body_base64)) }
  locks          = merge(local.local_locks, local.remote_locks)
  manifest_texts = { for id, object in data.aws_s3_object.manifest : id => base64decode(object.body_base64) }
  manifests      = { for id, raw in local.manifest_texts : id => jsondecode(raw) }
}

data "aws_s3_object" "lock" {
  for_each      = var.lock_refs
  bucket        = each.value.bucket
  key           = each.value.key
  version_id    = each.value.versionId
  download_body = true

  lifecycle {
    postcondition {
      condition     = sha256(base64decode(self.body_base64)) == each.value.sha256
      error_message = "The pinned TEE release lock version does not match the reviewed SHA256."
    }
  }
}

data "aws_s3_object" "manifest" {
  for_each      = local.locks
  bucket        = each.value.manifest.bucket
  key           = each.value.manifest.key
  version_id    = each.value.manifest.versionId
  download_body = true

  lifecycle {
    postcondition {
      condition     = sha256(base64decode(self.body_base64)) == each.value.manifest.sha256
      error_message = "The pinned release.json version does not match the reviewed SHA256."
    }
  }
}

data "terraform_remote_state" "platform" {
  backend = "s3"
  config = {
    bucket = var.platform_state_bucket
    key    = "tee/dev/${var.fleet_id}/platform/terraform.tfstate"
    region = var.aws_region
  }
}

# A failed precondition stops the plan. The lock selects objects; release.json
# supplies EIF identity, measurements, and the bridge tuple without retyping.
resource "terraform_data" "release_selection" {
  input = sort(keys(local.locks))

  lifecycle {
    precondition {
      condition     = data.terraform_remote_state.platform.outputs.fleet_id == var.fleet_id
      error_message = "Releases fleet_id must match the selected platform state."
    }
    precondition {
      condition     = length(local.locks) > 0 && length(setintersection(var.enclave_ids, keys(var.lock_refs))) == 0
      error_message = "Select at least one release and do not select the same ID from local and S3 locks."
    }
  }
}

resource "terraform_data" "release_gate" {
  for_each = local.locks
  input    = each.value.manifest.sha256

  lifecycle {
    precondition {
      condition = try(
        each.value.schemaVersion == 2 &&
        each.value.environment == "dev" &&
        each.value.enclaveId == each.key &&
        startswith(each.value.enclaveId, "enc-${substr(var.fleet_id, 4, length(var.fleet_id) - 4)}-") &&
        can(regex("^[a-f0-9]{64}$", each.value.manifest.sha256)) &&
        each.value.manifest.versionId != "null" &&
        length(each.value.manifest.versionId) > 0 &&
        can(regex("^[a-f0-9]{64}$", each.value.hostRuntimeBundle.sha256)) &&
        each.value.hostRuntimeBundle.versionId != "null" &&
        length(each.value.hostRuntimeBundle.versionId) > 0 &&
        can(regex("^[a-f0-9]{64}$", each.value.proxyBundle.sha256)) &&
        each.value.proxyBundle.versionId != "null" &&
        length(each.value.proxyBundle.versionId) > 0 &&
        can(regex("^ami-[a-fA-F0-9]+$", each.value.amiId)),
        false
      )
      error_message = "The selected deployment lock has invalid identity or artifact pins."
    }
    precondition {
      condition = try(
        local.manifests[each.key].schemaVersion == 1 &&
        can(regex("^[a-f0-9]{40}$", local.manifests[each.key].sourceCommit)) &&
        can(regex("^[a-f0-9]{64}$", local.manifests[each.key].eifSha256)) &&
        each.value.manifest.key == "artifacts/enclave/${local.manifests[each.key].sourceCommit}/${local.manifests[each.key].eifSha256}/release.json" &&
        local.manifests[each.key].eifObjectKey == "artifacts/enclave/${local.manifests[each.key].sourceCommit}/${local.manifests[each.key].eifSha256}/oxide.eif" &&
        alltrue([for pcr in [local.manifests[each.key].measurements.PCR0, local.manifests[each.key].measurements.PCR1, local.manifests[each.key].measurements.PCR2] : can(regex("^[a-fA-F0-9]{96}$", pcr))]),
        false
      )
      error_message = "release.json has an invalid schema, EIF reference, or PCR measurements."
    }
  }
  depends_on = [terraform_data.release_selection]
}

module "host_pool" {
  for_each = local.locks
  source   = "../modules/tee_host_pool"

  name              = local.name
  fleet_id          = var.fleet_id
  subnet_ids        = data.terraform_remote_state.platform.outputs.host_subnet_ids
  security_group_id = data.terraform_remote_state.platform.outputs.host_security_group_id
  host_proxy_port   = data.terraform_remote_state.platform.outputs.host_proxy_port
  release = {
    id                  = each.key
    manifest_bucket     = each.value.manifest.bucket
    manifest_key        = each.value.manifest.key
    manifest_version_id = each.value.manifest.versionId
    manifest_sha256     = each.value.manifest.sha256
    eif_object_key      = local.manifests[each.key].eifObjectKey
    eif_sha256          = local.manifests[each.key].eifSha256
    pcr0                = local.manifests[each.key].measurements.PCR0
    pcr1                = local.manifests[each.key].measurements.PCR1
    pcr2                = local.manifests[each.key].measurements.PCR2
    source_commit       = local.manifests[each.key].sourceCommit
    ami_id              = each.value.amiId
    host_runtime_bundle = {
      bucket     = each.value.hostRuntimeBundle.bucket
      key        = each.value.hostRuntimeBundle.key
      version_id = each.value.hostRuntimeBundle.versionId
      sha256     = each.value.hostRuntimeBundle.sha256
    }
    proxy_bundle = {
      bucket     = each.value.proxyBundle.bucket
      key        = each.value.proxyBundle.key
      version_id = each.value.proxyBundle.versionId
      sha256     = each.value.proxyBundle.sha256
    }
    bridge_context = {
      portal_address   = local.manifests[each.key].bridgeContext.PORTAL_ADDRESS
      l1_chain_id      = local.manifests[each.key].bridgeContext.L1_CHAIN_ID
      l2_token_address = local.manifests[each.key].bridgeContext.L2_TOKEN_ADDRESS
      rollup_version   = local.manifests[each.key].bridgeContext.ROLLUP_VERSION
    }
  }
  instance_type        = var.instance_type
  enclave_cpu_count    = var.enclave_cpu_count
  enclave_memory_mib   = var.enclave_memory_mib
  artifact_kms_key_arn = var.artifact_kms_key_arn
  desired_capacity     = 1
  max_size             = 2
  depends_on           = [terraform_data.release_gate]
}
