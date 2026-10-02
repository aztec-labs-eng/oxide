#!/usr/bin/env bash
# Shared resolver Terraform namespace selected by the deployer.
# shellcheck disable=SC2034

resolver_load_namespace() {
  : "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
  : "${NAMESTACK_ID:?NAMESTACK_ID is required}"

  [[ $TARGET_ENVIRONMENT =~ ^[a-z][a-z0-9-]{0,14}[a-z0-9]$ ]] || {
    echo 'TARGET_ENVIRONMENT must be a 2-16 character lowercase DNS label' >&2
    return 2
  }
  # The name stack ID grammar of tools/deploy/src/lib/unit_id.ts.
  [[ $NAMESTACK_ID =~ ^[a-z]{1,4}-v[1-9][0-9]*$ && ${#NAMESTACK_ID} -le 32 ]] || {
    echo 'NAMESTACK_ID must be 1-4 lowercase letters followed by -vN, at most 32 characters' >&2
    return 2
  }

  resolver_foundation_state_key="resolver/$TARGET_ENVIRONMENT/$NAMESTACK_ID/foundation/terraform.tfstate"
  resolver_runtime_state_key="resolver/$TARGET_ENVIRONMENT/$NAMESTACK_ID/runtime/terraform.tfstate"
}
