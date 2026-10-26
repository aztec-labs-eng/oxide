#!/usr/bin/env bash
# Source this from image preparation scripts after restoring the exact CI Noir build cache.
noir_image_artifacts_cached() {
  local repo_root=$1 artifact
  [[ ${NOIR_BUILD_CACHE_HIT:-false} == true ]] || return 1
  for artifact in \
    broadcaster_contract/target/broadcaster_contract-Broadcaster.json \
    name_notification_test_contract/target/name_notification_test_contract-NameNotificationTest.json \
    oxide_token_contract/target/oxide_token_contract-OxideToken.json \
    passkey_test_account_contract/target/passkey_test_account_contract-PasskeyTestAccount.json \
    frozen_deposits_refund/target/frozen_deposits_refund.json \
    frozen_notes_refund/target/frozen_notes_refund.json \
    unprocessed_deposit_refund/target/unprocessed_deposit_refund.json; do
    [[ -f $repo_root/noir-projects/$artifact ]] || return 1
  done
}
