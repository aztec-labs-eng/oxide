#!/usr/bin/env bash
#
# Seed the out-of-band values the bootstrap leaves empty: Secrets Manager
# slots and the env-registry JSON object. Run after scripts/bootstrap.sh.
#
# Values are read from interactive prompts (never command-line args), so nothing
# lands in shell history, and they are handed to the AWS CLI via a 0600 temp file
# rather than argv, so they never appear in `ps`.
#
# Re-runnable: each secret prompt may be left blank to skip it (putting a value
# just adds a new secret version). The env-registry object is only created if it
# does not already exist — it accumulates per-version deploy data and must never
# be clobbered.
#
# ENV_NAME=prod needs only the subset its deploy uses — deployer key, L1 RPC URL,
# Etherscan key, domain-owner key, resolver-record-owner key, resolver-circuit
# key — skip the Pimlico/paymaster/bundler prompts (prod provisions no ERC-4337
# stack) and the resolver L2 account (no first-party resolver service).
#
# Usage:
#   AWS_PROFILE=oxide scripts/seed-secrets.sh
#
# Environment overrides:
#   ENV_NAME      env to seed (selects bootstrap/envs/<env>.tfvars)  (default: dev)
#   AWS_PROFILE   AWS profile / SSO session                          (default: inherited)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_NAME="${ENV_NAME:-dev}"
TFVARS="$REPO_ROOT/bootstrap/envs/${ENV_NAME}.tfvars"

die() { echo "ERROR: $*" >&2; exit 1; }

tfvar() {
  grep -E "^[[:space:]]*$1[[:space:]]*=" "$TFVARS" | head -1 \
    | sed -E "s/^[^=]*=[[:space:]]*\"?([^\"]*)\"?[[:space:]]*\$/\1/"
}

# ---------- Preflight ----------

command -v aws >/dev/null 2>&1 || die "aws CLI not found on PATH."
command -v jq  >/dev/null 2>&1 || die "jq not found on PATH (needed for the resolver L2 account JSON)."
[ -f "$TFVARS" ]              || die "tfvars not found: $TFVARS (set ENV_NAME)."

ACCOUNT_ID="$(tfvar account_id)"
AWS_REGION="$(tfvar region)"; export AWS_REGION
[ -n "$ACCOUNT_ID" ] || die "could not read account_id from $TFVARS"

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but ${TFVARS} targets ${ACCOUNT_ID}."

KEY_SECRET="oxide/${ENV_NAME}/portal-deployer-key"
RPC_SECRET="oxide/${ENV_NAME}/l1-rpc-url"
ETHERSCAN_SECRET="oxide/${ENV_NAME}/etherscan-api-key"
PROVER_NODE_URL_SECRET="oxide/${ENV_NAME}/prover-node-url"
DOMAIN_OWNER_SECRET="oxide/${ENV_NAME}/domain-owner-key"
PIMLICO_API_KEY_SECRET="oxide/${ENV_NAME}/pimlico-api-key"
PIMLICO_SPONSORSHIP_POLICY_ID_SECRET="oxide/${ENV_NAME}/pimlico-sponsorship-policy-id"
PAYMASTER_SIGNER_SECRET="oxide/${ENV_NAME}/paymaster-signer-key"
BUNDLER_SECRET="oxide/${ENV_NAME}/bundler-key"
RESOLVER_RECORD_OWNER_SECRET="oxide/${ENV_NAME}/resolver-record-owner-key"
RESOLVER_CIRCUIT_SECRET="oxide/${ENV_NAME}/resolver-circuit-key"
RESOLVER_L2_ACCOUNT_SECRET="oxide/${ENV_NAME}/resolver-l2-account"
REGISTRY_BUCKET="oxide-env-registry-${ENV_NAME}"
REGISTRY_KEY="${ENV_NAME}.json"
KMS_ALIAS="alias/oxide-${ENV_NAME}"

# Secret values go through a 0600 temp file, never argv. Cleaned up on exit.
WORKDIR="$(mktemp -d)"; chmod 700 "$WORKDIR"
trap 'rm -rf "$WORKDIR"' EXIT

echo "Seeding '${ENV_NAME}' out-of-band values in account ${ACTUAL_ACCOUNT} (${AWS_REGION})."
echo "Leave a prompt blank to skip that item."
echo

# ---------- Helper: put a secret value via temp file ----------

put_secret() {
  local id="$1" value="$2" tmp
  aws secretsmanager describe-secret --secret-id "$id" >/dev/null 2>&1 \
    || die "secret slot ${id} does not exist — run scripts/bootstrap.sh first."
  tmp="$WORKDIR/secret"
  printf '%s' "$value" > "$tmp"
  aws secretsmanager put-secret-value --secret-id "$id" --secret-string "file://$tmp" --no-cli-pager >/dev/null
  rm -f "$tmp"
}

# Prompt for a 32-byte (0x + 64 hex) private key and seed it, or skip on blank.
prompt_hex32_secret() {
  local id="$1" label="$2" key
  read -rsp "${label} for ${id} (0x + 64 hex): " key; echo
  if [ -n "$key" ]; then
    [[ "$key" =~ ^0x[0-9a-fA-F]{64}$ ]] || die "${label} must be 0x followed by 64 hex chars (32 bytes)."
    put_secret "$id" "$key"
    echo "  - ${id}: new version written"
  else
    echo "  - ${id}: skipped"
  fi
}

# ---------- 1. Deployer EOA private key ----------

read -rsp "Deployer EOA private key for ${KEY_SECRET} (0x + 64 hex): " key; echo
if [ -n "$key" ]; then
  [[ "$key" =~ ^0x[0-9a-fA-F]{64}$ ]] || die "deployer key must be 0x followed by 64 hex chars (32 bytes)."
  put_secret "$KEY_SECRET" "$key"
  echo "  - ${KEY_SECRET}: new version written"
else
  echo "  - ${KEY_SECRET}: skipped"
fi

# ---------- 2. L1 RPC URL ----------

read -rsp "L1 RPC URL for ${RPC_SECRET} (single-node, incl. API key): " url; echo
if [ -n "$url" ]; then
  [[ "$url" =~ ^https?:// ]] || die "L1 RPC URL must start with http:// or https://."
  put_secret "$RPC_SECRET" "$url"
  echo "  - ${RPC_SECRET}: new version written"
else
  echo "  - ${RPC_SECRET}: skipped"
fi

# ---------- 3. Etherscan API key ----------

read -rsp "Etherscan V2 API key for ${ETHERSCAN_SECRET} (alphanumeric): " etherscan; echo
if [ -n "$etherscan" ]; then
  [[ "$etherscan" =~ ^[A-Za-z0-9]{20,}$ ]] || die "Etherscan API key must be 20+ alphanumeric chars."
  put_secret "$ETHERSCAN_SECRET" "$etherscan"
  echo "  - ${ETHERSCAN_SECRET}: new version written"
else
  echo "  - ${ETHERSCAN_SECRET}: skipped"
fi

# ---------- 4. Optional relayer prover node URL ----------

read -rsp "ProverNode RPC URL for ${PROVER_NODE_URL_SECRET} (optional, early withdrawal proofs): " prover_node_url; echo
if [ -n "$prover_node_url" ]; then
  [[ "$prover_node_url" =~ ^https?:// ]] || die "ProverNode RPC URL must start with http:// or https://."
  put_secret "$PROVER_NODE_URL_SECRET" "$prover_node_url"
  echo "  - ${PROVER_NODE_URL_SECRET}: new version written"
else
  echo "  - ${PROVER_NODE_URL_SECRET}: skipped"
fi

# ---------- 5. account-service config + signer keys ----------

prompt_hex32_secret "$DOMAIN_OWNER_SECRET" "Domain owner EOA private key"

read -rsp "Pimlico API key for ${PIMLICO_API_KEY_SECRET} (blank keeps self bundler/paymaster mode): " pimlico_api_key; echo
if [ -n "$pimlico_api_key" ]; then
  put_secret "$PIMLICO_API_KEY_SECRET" "$pimlico_api_key"
  echo "  - ${PIMLICO_API_KEY_SECRET}: new version written"
else
  echo "  - ${PIMLICO_API_KEY_SECRET}: skipped"
fi

read -rsp "Pimlico sponsorship policy id for ${PIMLICO_SPONSORSHIP_POLICY_ID_SECRET} (optional): " pimlico_policy; echo
if [ -n "$pimlico_policy" ]; then
  put_secret "$PIMLICO_SPONSORSHIP_POLICY_ID_SECRET" "$pimlico_policy"
  echo "  - ${PIMLICO_SPONSORSHIP_POLICY_ID_SECRET}: new version written"
else
  echo "  - ${PIMLICO_SPONSORSHIP_POLICY_ID_SECRET}: skipped"
fi

prompt_hex32_secret "$PAYMASTER_SIGNER_SECRET" "Paymaster signer EOA private key"
prompt_hex32_secret "$BUNDLER_SECRET" "Bundler EOA private key"

# ---------- 6. resolver-service keys + L2 account ----------

prompt_hex32_secret "$RESOLVER_RECORD_OWNER_SECRET" "Resolver record owner EOA private key"
prompt_hex32_secret "$RESOLVER_CIRCUIT_SECRET" "Resolver circuit private key (secp256k1)"

# L2 publishing account: JSON {secret,salt}, each 32-byte hex. Both halves are
# prompted; a blank secret skips the whole slot.
read -rsp "Resolver L2 account secret for ${RESOLVER_L2_ACCOUNT_SECRET} (0x + 64 hex): " l2_secret; echo
if [ -n "$l2_secret" ]; then
  [[ "$l2_secret" =~ ^0x[0-9a-fA-F]{64}$ ]] || die "L2 account secret must be 0x followed by 64 hex chars (32 bytes)."
  read -rsp "Resolver L2 account salt (0x + 64 hex): " l2_salt; echo
  [[ "$l2_salt" =~ ^0x[0-9a-fA-F]{64}$ ]] || die "L2 account salt must be 0x followed by 64 hex chars (32 bytes)."
  put_secret "$RESOLVER_L2_ACCOUNT_SECRET" "$(jq -nc --arg s "$l2_secret" --arg t "$l2_salt" '{secret:$s,salt:$t}')"
  echo "  - ${RESOLVER_L2_ACCOUNT_SECRET}: new version written"
else
  echo "  - ${RESOLVER_L2_ACCOUNT_SECRET}: skipped"
fi

# ---------- 7. Env-registry seed object (create only; never clobber) ----------

if aws s3api head-object --bucket "$REGISTRY_BUCKET" --key "$REGISTRY_KEY" >/dev/null 2>&1; then
  echo "  - s3://${REGISTRY_BUCKET}/${REGISTRY_KEY}: already exists, left untouched"
else
  printf '%s' '{"schemaVersion":"2","versions":{}}' \
    | aws s3 cp - "s3://${REGISTRY_BUCKET}/${REGISTRY_KEY}" \
        --content-type application/json --sse aws:kms --sse-kms-key-id "$KMS_ALIAS" --no-progress >/dev/null
  echo "  - s3://${REGISTRY_BUCKET}/${REGISTRY_KEY}: seeded empty registry"
fi

echo
echo "Done. (Fund the deployer and resolver record owner EOAs. Fund the bundler/paymaster only for self mode.)"
echo "(Relayer L1 keys are version-scoped: seed one per version via deploy/deploy seed --relayer-key.)"
