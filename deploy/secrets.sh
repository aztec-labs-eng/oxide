#!/usr/bin/env bash
#
# Phase B: fill the Secrets Manager slots the bootstrap created empty, and create the env's manifest
# object. Run after deploy/bootstrap.sh and before the env deploy.
#
#   AWS_PROFILE=oxide ENV_NAME=prod deploy/secrets.sh
#
# Prompted values never reach argv or shell history. Each also reads from OXIDE_SECRET_<SLOT> — the
# slot uppercased, `/` and `-` as `_` — which is how CI supplies them without a terminal. Generated
# keys are write-if-empty, so a re-run never rotates a live key. The deployer, TEE registrar and
# resolver record owner are KMS keys from 30-keys and are not seeded here.
#
# Slot names are given relative to `oxide/<env>/`, so they carry the owning layer: the protocol's
# slots sit at the root of that scope and the resolver's under `resolver/`.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/../infra" && pwd)"
ENV_NAME="${ENV_NAME:-dev}"
ENVS_JSON="$INFRA_DIR/oxide/envs.json"

die() { echo "ERROR: $*" >&2; exit 1; }

for tool in aws jq cast; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found on PATH."
done
[ -f "$ENVS_JSON" ] || die "envs.json not found: $ENVS_JSON"

ACCOUNT_ID="$(jq -re --arg e "$ENV_NAME" '.[$e].account_id' "$ENVS_JSON")" \
  || die "no account_id for '${ENV_NAME}' in ${ENVS_JSON} (set ENV_NAME)."
AWS_REGION="$(jq -re --arg e "$ENV_NAME" '.[$e].region' "$ENVS_JSON")" \
  || die "no region for '${ENV_NAME}' in ${ENVS_JSON}."
export AWS_REGION

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but envs.json puts ${ENV_NAME} in ${ACCOUNT_ID}."

WORKDIR="$(mktemp -d)"; chmod 700 "$WORKDIR"
trap 'rm -rf "$WORKDIR"' EXIT

# Values reach the CLI through a 0600 file, never argv, so they stay out of `ps`.
put() {
  local slot="oxide/${ENV_NAME}/$1"
  aws secretsmanager describe-secret --secret-id "$slot" >/dev/null 2>&1 \
    || die "slot ${slot} does not exist — run deploy/bootstrap.sh (the resolver's slots come from --tree resolver)."
  printf '%s' "$2" >"$WORKDIR/value"
  aws secretsmanager put-secret-value --secret-id "$slot" --secret-string "file://$WORKDIR/value" --no-cli-pager >/dev/null
  rm -f "$WORKDIR/value"
}

# GetSecretValue fails the same way for an absent slot and a slot with no version, which is the
# distinction that does not matter here: both mean nothing would be overwritten.
current_value() {
  aws secretsmanager get-secret-value --secret-id "oxide/${ENV_NAME}/$1" --query SecretString --output text 2>/dev/null || true
}

has_value() {
  [ -n "$(current_value "$1")" ]
}

# A fourth argument of `optional` lets a slot stay empty with no terminal; every other slot is fatal
# there, because a silent skip surfaces much later as a deploy step failing on a missing parameter. A
# fifth of `visible` echoes the input, for a slot holding a public value a typo would otherwise hide.
prompt() {
  local slot="$1" label="$2" pattern="$3" requirement="${4:-required}" echoing="${5:-hidden}"
  local var value
  var="OXIDE_SECRET_$(printf '%s' "$slot" | tr 'a-z/-' 'A-Z__')"
  value="${!var-}"

  if [ -z "$value" ] && [ -t 0 ]; then
    if [ "$echoing" = visible ]; then
      read -rp "$label → $slot (blank skips): " value
    else
      read -rsp "$label → $slot (blank skips): " value; echo
    fi
  fi

  if [ -z "$value" ]; then
    if [ "$requirement" = optional ] || [ -t 0 ]; then
      echo "  skip  $slot"
      return
    fi
    die "$slot: no terminal to prompt at, and \$$var is unset."
  fi

  [[ "$value" =~ $pattern ]] || die "$slot must match $pattern."

  # An unchanged value writes nothing, so a nightly re-run adds no version.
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

echo "Seeding '${ENV_NAME}' in ${ACCOUNT_ID} (${AWS_REGION})."

prompt l1-rpc-url        "L1 RPC URL, single node, embeds the provider key" '^https?://'
prompt etherscan-api-key "Etherscan V2 API key"                            '^[A-Za-z0-9]{20,}$'
# Dev holds its own domain owner, because its names are disposable and it is the only env where the name-claim
# flow can be exercised end to end. Everywhere else the names are zkmoney's and so is the key, so we take the
# address: a key here would carry no authority and nothing would read it.
if [ "$ENV_NAME" = "dev" ]; then
  generate resolver/domain-owner-key "fund"
else
  prompt resolver/domain-owner "AccountRegistry domainOwner, public address, its holder signs every name claim" \
    '^0x[0-9a-fA-F]{40}$' required visible
fi
generate resolver/circuit-key      "derivation material, nothing to fund:"

# prod deploys no ERC-4337 stack and runs no relayer, so nothing there reads these five. Both AA keys
# are read at deploy time even in Pimlico mode — the paymaster bakes their addresses in.
if [ "$ENV_NAME" != "prod" ]; then
  prompt prover-node-url                   "ProverNode RPC URL, relayer early-withdrawal proofs" '^https?://'
  prompt resolver/pimlico-api-key               "Pimlico API key, blank keeps self bundler/paymaster"  '.' optional
  prompt resolver/pimlico-sponsorship-policy-id "Pimlico sponsorship policy id"                       '.' optional
  generate resolver/paymaster-signer-key "stake"
  generate resolver/bundler-key          "fund"
fi

# Accumulates per-version deploy data, so it is created once and never clobbered.
MANIFEST_BUCKET="oxide-env-manifest-${ENV_NAME}-${ACCOUNT_ID}"
if aws s3api head-object --bucket "$MANIFEST_BUCKET" --key "${ENV_NAME}.json" >/dev/null 2>&1; then
  echo "  keep  s3://${MANIFEST_BUCKET}/${ENV_NAME}.json"
else
  printf '%s' '{"schemaVersion":"3","versions":{}}' \
    | aws s3 cp - "s3://${MANIFEST_BUCKET}/${ENV_NAME}.json" \
        --content-type application/json --sse aws:kms --sse-kms-key-id "alias/oxide-${ENV_NAME}" --no-progress >/dev/null
  echo "  wrote s3://${MANIFEST_BUCKET}/${ENV_NAME}.json"
fi

echo
echo "Relayer L1 keys are version-scoped: oxide relayer seed --relayer-key."
