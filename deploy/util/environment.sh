#!/usr/bin/env bash
# shellcheck shell=bash

_OXIDE_ENV_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OXIDE_REPO_ROOT="$(cd "${_OXIDE_ENV_LIB_DIR}/../.." && pwd)"
OXIDE_ENVIRONMENTS_FILE="${OXIDE_ENVIRONMENTS_FILE:-${OXIDE_REPO_ROOT}/infra/environments.yaml}"

oxide::environment_json() {
  local env_name="$1"
  command -v jq >/dev/null 2>&1 || { echo "ERROR: jq is required to validate infra/environments.yaml." >&2; return 2; }
  [ -r "$OXIDE_ENVIRONMENTS_FILE" ] || { echo "ERROR: cannot read $OXIDE_ENVIRONMENTS_FILE." >&2; return 2; }

  local document
  document="$(oxide::yaml_document_json)" || {
    echo "ERROR: invalid YAML in $OXIDE_ENVIRONMENTS_FILE." >&2
    return 2
  }

  jq -e --arg env "$env_name" '
    def fail($m): error($m);
    def fqdn: type == "string" and test("^(\\*\\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$");
    def cidr:
      type == "string"
      and test("^[0-9]{1,3}(?:\\.[0-9]{1,3}){3}/(?:[0-9]|[12][0-9]|3[0-2])$")
      and ((split("/")[0] | split(".") | all(.[]; tonumber <= 255)));
    if .schema_version != 1 then fail("schema_version must be 1") else . end
    | if (.github_oidc_defaults.url | type) != "string" or (.github_oidc_defaults.url | test("^https://[^[:space:]]+$") | not) then fail("github_oidc_defaults.url must be HTTPS") else . end
    | if (.github_oidc_defaults.audiences | type) != "array" or (.github_oidc_defaults.audiences | length) == 0 then fail("github_oidc_defaults.audiences must be non-empty") else . end
    | if (.github_oidc_defaults.thumbprints | type) != "array" or any(.github_oidc_defaults.thumbprints[]; test("^[0-9a-f]{40}$") | not) then fail("github_oidc_defaults.thumbprints must be SHA-1 hex strings") else . end
    | if ($env | test("^[a-z][a-z0-9-]{1,30}$") | not) then fail("invalid environment name") else . end
    | .environments[$env] // fail("environment not declared")
    | . as $environment
    | if (.tier == "development" or .tier == "testnet" or .tier == "production") | not then fail("tier must be development, testnet, or production") else . end
    | if (.aws.account_id | type) != "string" or (.aws.account_id | test("^[0-9]{12}$") | not) then fail("aws.account_id must be 12 digits") else . end
    | if (.aws.region | type) != "string" or (.aws.region | test("^[a-z]{2}(?:-gov)?-[a-z]+-[0-9]+$") | not) then fail("aws.region is invalid") else . end
    | if (.aws.organization_id != null and ((.aws.organization_id | type) != "string" or (.aws.organization_id | test("^o-[a-z0-9]{10,32}$") | not))) then fail("aws.organization_id is invalid") else . end
    | if (.aws.require_default_vpc | type) != "boolean" then fail("aws.require_default_vpc must be boolean") else . end
    | if (.aws.operator_principal_arns | type) != "array" then fail("aws.operator_principal_arns must be an array") else . end
    | if ([.aws.operator_principal_arns[]] | unique | length) != (.aws.operator_principal_arns | length) then fail("operator principal ARNs must be unique") else . end
    | if any(.aws.operator_principal_arns[]; (test("^arn:aws:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$") | not) or (split(":")[4] != $environment.aws.account_id)) then fail("operator principals must be stable IAM role ARNs in the environment account") else . end
    | if (.lifecycle.ephemeral | type) != "boolean" or (.lifecycle.allow_automated_destroy | type) != "boolean" then fail("lifecycle fields must be boolean") else . end
    | if (.lifecycle.allow_automated_destroy and (.lifecycle.ephemeral | not)) then fail("automated destroy requires ephemeral lifecycle") else . end
    | if (.chain.l1_chain_id | type) != "string" or (.chain.l1_chain_id | test("^[0-9]+$") | not) then fail("chain.l1_chain_id is invalid") else . end
    | if (.network_access.allowed_ssh_cidr | cidr | not) then fail("network_access.allowed_ssh_cidr is invalid") else . end
    | if (.network_access.account_public_cidr | cidr | not) then fail("network_access.account_public_cidr is invalid") else . end
    | if (.public_edge.enabled | type) != "boolean" then fail("public_edge.enabled must be boolean") else . end
    | if ((.public_edge.enabled == false and (.public_edge.incomplete_reason // "") != "") | not) and .aws.organization_id == null then fail("aws.organization_id is required") else . end
    | if ((.public_edge.enabled == false and (.public_edge.incomplete_reason // "") != "") | not) and (.aws.operator_principal_arns | length) == 0 then fail("operator_principal_arns must be non-empty") else . end
    | if .public_edge.enabled then
        if (.public_edge.zone_name | fqdn | not) then fail("public_edge.zone_name is invalid") else . end
        | if (.public_edge.delegation.mode != "same-account" and .public_edge.delegation.mode != "external") then fail("delegation.mode is invalid") else . end
        | if (.public_edge.delegation.parent_zone_name | fqdn | not) then fail("delegation.parent_zone_name is invalid") else . end
        | if (.public_edge.certificate.region != .aws.region) then fail("certificate region must match the environment region") else . end
        | if (.public_edge.certificate.primary_domain | fqdn | not) then fail("certificate.primary_domain is invalid") else . end
        | if (.public_edge.certificate.subject_alternative_names | type) != "array" or any(.public_edge.certificate.subject_alternative_names[]; fqdn | not) then fail("certificate SANs are invalid") else . end
      else . end
    | . + {name: $env}
  ' <<<"$document"
}

oxide::supported_environments() {
  oxide::yaml_document_json | jq -er '.environments | keys | join(", ")'
}

oxide::yaml_document_json() {
  oxide::yaml_file_json "$OXIDE_ENVIRONMENTS_FILE"
}

oxide::yaml_file_json() {
  local file="$1"
  if command -v yq >/dev/null 2>&1; then
    yq -e -o=json '.' "$file"
    return
  fi
  command -v ruby >/dev/null 2>&1 || {
    echo "ERROR: reading infra/environments.yaml requires yq or Ruby." >&2
    return 2
  }
  ruby -ryaml -rjson -e 'puts JSON.generate(YAML.safe_load(File.read(ARGV.fetch(0)), aliases: false))' \
    "$file"
}

oxide::terraform_environment_json() {
  local env_name="$1" tree="$2" env_json
  env_json="$(oxide::environment_json "$env_name")" || return
  case "$tree" in world | protocol | resolver | relayer) ;; *) echo "ERROR: tree must be world, protocol, resolver, or relayer." >&2; return 2 ;; esac

  jq -e --arg tree "$tree" '
    . as $e
    | if ($e.aws.organization_id == null or ($e.aws.operator_principal_arns | length) == 0) and ($tree == "protocol" or $tree == "resolver")
      then error("environment identity contract is incomplete for key provisioning") else . end
    | if $tree == "world" or $tree == "relayer" then
        {environment_tier: $e.tier, ephemeral: $e.lifecycle.ephemeral}
      elif $tree == "protocol" then
        {
          environment_tier: $e.tier,
          l1_chain_id: $e.chain.l1_chain_id,
          operator_principal_arns: $e.aws.operator_principal_arns,
          organization_id: $e.aws.organization_id,
          key_step_up_mechanism: $e.key_policy.step_up_mechanism,
          ephemeral: $e.lifecycle.ephemeral,
          fleet_domain_name: (if $e.public_edge.enabled then $e.public_edge.zone_name else "" end),
          certificate_primary_domain: (if $e.public_edge.enabled then $e.public_edge.certificate.primary_domain else "" end),
          certificate_subject_alternative_names: (if $e.public_edge.enabled then $e.public_edge.certificate.subject_alternative_names else [] end),
          geo_blocked_countries: null,
          tee_fleet_container_insights: null
        }
      else
        {
          environment_tier: $e.tier,
          operator_principal_arns: $e.aws.operator_principal_arns,
          organization_id: $e.aws.organization_id,
          key_step_up_mechanism: $e.key_policy.step_up_mechanism,
          ephemeral: $e.lifecycle.ephemeral,
          allowed_ssh_cidr: $e.network_access.allowed_ssh_cidr,
          account_public_cidr: $e.network_access.account_public_cidr,
          geo_blocked_countries: []
        }
      end
  ' <<<"$env_json"
}
