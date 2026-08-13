# Inputs split three ways: identity (account/env/version), the fleet sizing the deployment env profile
# dictates, and the artifact facts fleet-stage.sh measured this run. Nothing here is a secret — the
# fleet's runtime config reaches instances through the boot bundle and SSM, never through state.
#
# The sizing values deliberately have no defaults. `deployment_env_profile.ts` is the single source of
# truth for them and the wrapper passes each one; a default here would be a second, silently-stale copy.

variable "deployment_env_name" {
  description = "Logical env name (dev | staging | prod | sandbox). Selects the /oxide/<deployment-env>/shared/* handles this root reads."
  type        = string
  validation {
    condition     = contains(["dev", "staging", "prod", "sandbox"], var.deployment_env_name)
    error_message = "deployment_env_name must be one of dev, staging, prod, sandbox."
  }
}

variable "version_name" {
  description = "Version slot id (e.g. v4). Scopes every resource name and the /oxide/<deployment-env>/versions/<version>/* SSM prefix."
  type        = string
  # Matches requireVersionLabel in cli_args.ts. Length is bounded there at 31; the real ceiling for a
  # fleet is the 32-char ELB name, which the check block in main.tf enforces against the full name.
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.version_name))
    error_message = "version_name must be lowercase [a-z0-9-] starting with a letter (e.g. v4)."
  }
}

# ---------- Fleet sizing (deployment env profile) ----------

variable "instance_type" {
  description = "Enclave host EC2 type. Must be a Nitro Enclaves-capable type; the launch template enables enclaves."
  type        = string
}

variable "max_size" {
  description = "Ceiling on fleet capacity. The floor is raised by 04-register after it approves the PCR0, never here."
  type        = number
  validation {
    condition     = var.max_size >= 1
    error_message = "max_size must be at least 1."
  }
}

variable "min_capacity" {
  description = "Capacity floor 04-register raises the group to. Read here only as the below-floor alarm's threshold — the ASG is created at 0 and this root never sets its min."
  type        = number
  validation {
    condition     = var.min_capacity >= 1
    error_message = "min_capacity must be at least 1."
  }
}

variable "router_count" {
  description = "Fargate router tasks fronting the fleet."
  type        = number
  validation {
    condition     = var.router_count >= 1
    error_message = "router_count must be at least 1."
  }
}

variable "drain_grace_seconds" {
  description = "How long a terminating host stays resolvable for sealed calls already addressed to it. Sized to the longest legal request on prod; short on test deployment envs, where a client retry is free."
  type        = number
}

variable "deregister_settle_seconds" {
  description = "Linger between Cloud Map deregistration and releasing the termination hook, so router caches forget the host before its IP dies."
  type        = number
}

variable "fee_juice_low_threshold" {
  description = "Fee-juice-low alarm floor for the version's L2 fee payer, in whole fee juice."
  type        = number
}

variable "enable_relayer_host" {
  description = "Whether this version runs its own relayer host. False where the deployment env profile runs no relayer (prod)."
  type        = bool
}

# ---------- Artifact facts (fleet-stage.sh output) ----------

variable "eif_s3_key" {
  description = "Key of this version's EIF in the fleet artifacts bucket. Hosts pull exactly this object, so the running PCR0 is the measured one."
  type        = string
}

variable "eif_sha256" {
  description = "SHA-256 of the EIF, checked by the host boot agent before the enclave is started."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.eif_sha256))
    error_message = "eif_sha256 must be 64 lowercase hex characters."
  }
}

variable "bundle_s3_key" {
  description = "Key of the boot bundle (fleet agents + systemd units) staged beside the EIF."
  type        = string
}

variable "proxy_image" {
  description = "Fully-qualified tee-proxy image URI the host runs alongside the enclave."
  type        = string
}

variable "router_image" {
  description = "Fully-qualified tee-router image URI the Fargate service runs."
  type        = string
}

variable "registrar_image" {
  description = "Fully-qualified tee-registrar image URI the registrar Lambda runs."
  type        = string
}
