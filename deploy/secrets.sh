#!/usr/bin/env bash
# Internal secrets engine. Operators enter through:
#   ./oxide <world|protocol|resolver|relayer> secrets --env <e>
# The dispatcher owns --tree and appends it after caller arguments.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=util/environment.sh
source "$SCRIPT_DIR/util/environment.sh"
[ -n "${ENV_NAME:-}" ] || { echo "ERROR: ENV_NAME is not set — run this through ./oxide, which requires --env." >&2; exit 1; }
DEPLOYABLE="${DEPLOYABLE:-all}"

die() { echo "ERROR: $*" >&2; exit 1; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --tree)
      shift
      [ "$#" -gt 0 ] || die "--tree needs a value (world, protocol, resolver, relayer or all)."
      DEPLOYABLE="$1"
      ;;
    *) die "unknown argument '$1' (use ./oxide <world|protocol|resolver|relayer> secrets --env <e>)." ;;
  esac
  shift
done

case "$DEPLOYABLE" in
  world | protocol | resolver | relayer | all) ;;
  *) die "--tree must be world, protocol, resolver, relayer or all (got '${DEPLOYABLE}')." ;;
esac

seeds() { [ "$DEPLOYABLE" = all ] || [ "$DEPLOYABLE" = "$1" ]; }

for tool in aws jq cast; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found on PATH."
done
ENV_JSON="$(oxide::environment_json "$ENV_NAME")" || die "invalid environment '${ENV_NAME}' in infra/environments.yaml."
ACCOUNT_ID="$(jq -er '.aws.account_id' <<<"$ENV_JSON")"
AWS_REGION="$(jq -er '.aws.region' <<<"$ENV_JSON")"
ENV_TIER="$(jq -er '.tier' <<<"$ENV_JSON")"
export AWS_REGION

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but infra/environments.yaml puts ${ENV_NAME} in ${ACCOUNT_ID}."

WORKDIR="$(mktemp -d)"; chmod 700 "$WORKDIR"
trap 'rm -rf "$WORKDIR"' EXIT

put() {
  local slot="oxide/${ENV_NAME}/$1"
  aws secretsmanager describe-secret --secret-id "$slot" >/dev/null 2>&1 \
    || die "slot ${slot} does not exist — run './oxide ${DEPLOYABLE} bootstrap --env ${ENV_NAME}' first."
  printf '%s' "$2" >"$WORKDIR/value"
  aws secretsmanager put-secret-value --secret-id "$slot" --secret-string "file://$WORKDIR/value" --no-cli-pager >/dev/null
  rm -f "$WORKDIR/value"
}

current_value() {
  aws secretsmanager get-secret-value --secret-id "oxide/${ENV_NAME}/$1" --query SecretString --output text 2>/dev/null || true
}

has_value() {
  [ -n "$(current_value "$1")" ]
}

prompt() {
  local slot="$1" label="$2" pattern="$3" requirement="${4:-required}" echoing="${5:-hidden}"
  local var value supplied=false
  var="OXIDE_SECRET_$(printf '%s' "$slot" | tr 'a-z/-' 'A-Z__')"
  [ "${!var+x}" = x ] && supplied=true
  value="${!var-}"

  if [ "$supplied" = false ] && [ -z "$value" ] && [ -t 0 ]; then
    if [ "$echoing" = visible ]; then
      read -rp "$label → $slot (blank skips): " value
    else
      read -rsp "$label → $slot (blank skips): " value; echo
    fi
  fi

  if [ -z "$value" ]; then
    # A seeded slot is already satisfied — a non-interactive re-run must be a no-op, not a failure.
    if has_value "$slot"; then
      echo "  keep  $slot"
      return
    fi
    if [ "$requirement" = optional ] || [ -t 0 ]; then
      echo "  skip  $slot"
      return
    fi
    die "$slot: empty, no terminal to prompt at, and \$$var is unset."
  fi

  [[ "$value" =~ $pattern ]] || die "$slot must match $pattern."

  if [ "$(current_value "$slot")" = "$value" ]; then
    echo "  keep  $slot"
    return
  fi
  put "$slot" "$value"
  echo "  wrote $slot"
}

generate() {
  if has_value "$1"; then
    echo "  keep  $1"
    return
  fi
  local wallet
  wallet="$(cast wallet new --json)"
  put "$1" "$(jq -re '.[0].private_key' <<<"$wallet")"
  echo "  wrote $1 — $2 $(jq -re '.[0].address' <<<"$wallet")"
}

echo "Seeding '${ENV_NAME}' tree '${DEPLOYABLE}' in ${ACCOUNT_ID} (${AWS_REGION})."

if seeds world; then
  prompt l1-rpc-url        "L1 RPC URL, single node, embeds the provider key" '^https?://'
  prompt etherscan-api-key "Etherscan V2 API key"                            '^[A-Za-z0-9]{20,}$'
fi

if seeds protocol; then
  # The registrar pays gas for permissionless fleet registration and holds no authority. Keep its
  # EOA in the dedicated Secrets Manager slot when the environment does not provision a native key.
  if aws ssm get-parameter --name "/oxide/${ENV_NAME}/keys/tee-registrar/arn" >/dev/null 2>&1; then
    echo "  keep  tee-registrar KMS signer"
  else
    generate tee-registrar-key "fund"
  fi

  MANIFEST_BUCKET="oxide-env-manifest-${ENV_NAME}-${ACCOUNT_ID}"
  if aws s3api head-object --bucket "$MANIFEST_BUCKET" --key "${ENV_NAME}.json" >/dev/null 2>&1; then
    echo "  keep  s3://${MANIFEST_BUCKET}/${ENV_NAME}.json"
  else
    printf '%s' '{"schemaVersion":"3","versions":{}}' \
      | aws s3 cp - "s3://${MANIFEST_BUCKET}/${ENV_NAME}.json" \
          --content-type application/json --sse aws:kms --sse-kms-key-id "alias/oxide-${ENV_NAME}" --no-progress >/dev/null
    echo "  wrote s3://${MANIFEST_BUCKET}/${ENV_NAME}.json"
  fi
fi

if seeds resolver; then
  if [ "$ENV_TIER" = development ]; then
    generate resolver/domain-owner-key "fund"
  else
    prompt resolver/domain-owner "AccountRegistry domainOwner, public address, its holder signs every name claim" \
      '^0x[0-9a-fA-F]{40}$' required visible
  fi
  generate resolver/circuit-key "derivation material, nothing to fund:"

  prompt resolver/claim-fpc-class-id "zkmoney claim_fpc class id, from a build on the pinned aztec toolchain" \
    '^0x[0-9a-fA-F]{1,64}$' required visible
  prompt resolver/claim-fpc-password-hash "poseidon2 hash of zkmoney's ClaimFPC configure password" \
    '^0x[0-9a-fA-F]{1,64}$'
  prompt resolver/claim-fpc-salt "zkmoney's own CLAIM_FPC_SALT, not one you invent (blank derives ours)" \
    '^0x[0-9a-fA-F]{1,64}$' optional visible

  if [ "$ENV_TIER" = production ]; then
    prompt resolver/account-factory "OxideAccountFactory address zkmoney deployed on mainnet" \
      '^0x[0-9a-fA-F]{40}$' required visible
  fi

  if [ "$ENV_TIER" != production ]; then
    prompt resolver/pimlico-api-key               "Pimlico API key, blank keeps self bundler/paymaster"  '.' optional
    prompt resolver/pimlico-sponsorship-policy-id "Pimlico sponsorship policy id"                       '.' optional
    generate resolver/paymaster-signer-key "stake"
    generate resolver/bundler-key          "fund"
  fi
fi

if seeds relayer && [ "$ENV_TIER" != production ]; then
  prompt relayer/prover-node-url "ProverNode RPC URL, relayer early-withdrawal proofs" '^https?://'
fi
