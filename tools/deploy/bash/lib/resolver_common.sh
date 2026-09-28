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
  [[ $NAMESTACK_ID =~ ^[a-z][a-z0-9-]{0,12}[a-z0-9]$ ]] || {
    echo 'NAMESTACK_ID must be a 2-14 character lowercase DNS label' >&2
    return 2
  }
  (( ${#TARGET_ENVIRONMENT} + ${#NAMESTACK_ID} <= 17 )) || {
    echo 'TARGET_ENVIRONMENT and NAMESTACK_ID make the resolver resource name too long' >&2
    return 2
  }

  resolver_foundation_state_key="resolver/$TARGET_ENVIRONMENT/$NAMESTACK_ID/foundation/terraform.tfstate"
  resolver_runtime_state_key="resolver/$TARGET_ENVIRONMENT/$NAMESTACK_ID/runtime/terraform.tfstate"
}
