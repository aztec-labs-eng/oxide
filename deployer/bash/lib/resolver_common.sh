#!/usr/bin/env bash
# Shared resolver Terraform namespace selected by the deployer.
# shellcheck disable=SC2034

resolver_load_namespace() {
  : "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
  : "${OPERATOR_ID:?OPERATOR_ID is required}"

  [[ $TARGET_ENVIRONMENT =~ ^[a-z][a-z0-9-]{0,14}[a-z0-9]$ ]] || {
    echo 'TARGET_ENVIRONMENT must be a 2-16 character lowercase DNS label' >&2
    return 2
  }
  # The operator ID grammar of deployer/src/lib/unit_id.ts.
  [[ $OPERATOR_ID =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ && ${#OPERATOR_ID} -le 32 ]] || {
    echo 'OPERATOR_ID must be a lowercase DNS label, at most 32 characters' >&2
    return 2
  }

  resolver_foundation_state_key="resolver/$TARGET_ENVIRONMENT/$OPERATOR_ID/foundation/terraform.tfstate"
  resolver_runtime_state_key="resolver/$TARGET_ENVIRONMENT/$OPERATOR_ID/runtime/terraform.tfstate"
}
