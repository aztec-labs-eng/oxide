#!/usr/bin/env bash
#
# Validates the key manifests two ways. Neither phase touches AWS.
#
#   coverage  every piece of key material in the repo is declared in the manifests of exactly the
#             environments that have it, and nothing is declared that an environment cannot have.
#             Which environments those are is read from the deploy profile, not written down here.
#   rules     each manifest satisfies the platform's registry rules (needs terraform + the kms
#             module; set KMS_LOCAL to a kms checkout to run without git access to the private repo).
#
# Usage:
#   ./validate.sh                     both phases
#   ./validate.sh --coverage-only     skip terraform
#   KMS_LOCAL=~/src/kms ./validate.sh
#   ./validate.sh --root <dir>        validate a different tree (used by this script's own tests)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
COVERAGE_ONLY=false

while [ $# -gt 0 ]; do
  case "$1" in
    --coverage-only) COVERAGE_ONLY=true; shift ;;
    --root) ROOT="$(cd "$2" && pwd)"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

KEYS_DIR="$ROOT/infra/keys"
BOOTSTRAP_TF="$ROOT/infra/bootstrap/main.tf"
FLEET_TF="$ROOT/infra/modules/tee-fleet/main.tf"
STATE_TS="$ROOT/yarn-project/deploy-lib/src/state.ts"
PROFILE_TS="$ROOT/yarn-project/deploy-lib/src/env_profile.ts"
ENVS="dev staging prod"

fail=0
note() { printf '  %s\n' "$*"; }
bad()  { printf '  FAIL  %s\n' "$*"; fail=1; }

for f in "$BOOTSTRAP_TF" "$FLEET_TF" "$STATE_TS" "$PROFILE_TS"; do
  [ -f "$f" ] || { echo "missing source file: $f" >&2; exit 2; }
done

# ─────────────────────────────────────────────────────────────────────────────
#  Secrets Manager slots that are NOT key material.
#
#  Provider credentials and endpoints. They belong in a secrets inventory, not a signing-key
#  registry — but they have to be named here, or "this slot has no manifest entry" could not tell
#  a deliberate omission from a forgotten key.
# ─────────────────────────────────────────────────────────────────────────────
CREDENTIALS="l1-rpc-url etherscan-api-key prover-node-url pimlico-api-key pimlico-sponsorship-policy-id"

# ─────────────────────────────────────────────────────────────────────────────
#  Key material → manifest id, and which environments hold it.
#
#  `always` | `aa` (deploysAccountAbstraction) | `relayer` (requiresRelayer) | `feejuice`
#  (feePayment == fee-juice). The predicate names a profile flag; its value per environment is
#  read from env_profile.ts below, so this table cannot drift from the deploy's own behaviour.
# ─────────────────────────────────────────────────────────────────────────────
MATERIAL="
portal-deployer-key|deployer|always
domain-owner-key|domain-owner|always
resolver-record-owner-key|resolver-record-owner|always
resolver-circuit-key|resolver-circuit|always
tee-registrar-key|tee-registrar|always
paymaster-signer-key|paymaster-signer|aa
bundler-key|bundler|aa
relayer-key|relayer|relayer
l2-operator-account-secret|l2-operator-account|always
l2-resolver-account-secret|l2-resolver-account|always
fee-juice-pending-claim|fee-juice-claim|feejuice
"

# Generated inside the enclave and stored nowhere, so no slot discovery can find them. Declared in
# every manifest because an inventory that omits the keys nobody holds cannot be read as complete.
ENCLAVE_IDS="enclave-signing enclave-hpke"

# Every id the manifests may contain. Anything else is either a typo or a key nobody mapped.
KNOWN_IDS="$(printf '%s\n' "$MATERIAL" | awk -F'|' 'NF==3{print $2}') $ENCLAVE_IDS"

lookup() { printf '%s\n' "$MATERIAL" | awk -F'|' -v k="$1" 'NF==3 && $1==k {print $2"|"$3}'; }
has() { printf '%s\n' $2 | grep -qxF "$1"; }

# ─────────────────────────────────────────────────────────────────────────────
#  Phase 1 — coverage
# ─────────────────────────────────────────────────────────────────────────────
echo "── coverage"

# Read a flag out of one environment's block in the deploy profile.
profile_flag() {
  awk -v want="  $1: {" 'index($0, want)==1 {inside=1} inside && /^  \},/ {exit} inside' "$PROFILE_TS" \
    | grep -E "^\s+$2:" | head -1 | sed -E "s/.*:[[:space:]]*'?([a-zA-Z-]+)'?.*/\1/"
}

# Secrets Manager slot names, from the bootstrap root and the tee-fleet module (whose slot uses a
# literal path rather than the shared prefix, which is how grep-based inventories miss it).
discovered_sm="$(grep -rhoE 'name *= *"(\$\{local\.secrets_prefix\}|oxide/\$\{var\.env_name\})/[a-z0-9-]+"' \
  "$BOOTSTRAP_TF" "$FLEET_TF" | sed -E 's/.*\/([a-z0-9-]+)"/\1/' | sort -u)"

# Version-scoped SecureStrings, from the constants the deploy writes them under.
discovered_ssm="$( {
  awk '/^export const L2_ACCOUNT_KEYS/,/\] as const;/' "$STATE_TS" | grep -oE "'[a-z0-9-]+-secret'"
  grep -oE "relayerKey: '[a-z0-9-]+'" "$STATE_TS" | grep -oE "'[a-z0-9-]+'"
  grep -oE "'fee-juice-pending-claim'" "$STATE_TS"
} | tr -d "'" | sort -u)"

note "secrets manager slots discovered: $(printf '%s\n' "$discovered_sm" | wc -l | tr -d ' ')"
note "version securestrings discovered: $(printf '%s\n' "$discovered_ssm" | wc -l | tr -d ' ')"

# A fourth SecureString write site means key material this table has never been shown. Counting the
# sites rather than the names catches a new one written under a constant nobody thought to grep.
secure_sites="$(perl -0ne 'my $n=0; while (/this\.put\(((?:[^()]|\([^()]*\))*)\)/gs) { $n++ if $1 =~ /,\s*true\s*(,|$)/s } print $n' "$STATE_TS")"
if [ "$secure_sites" -ne 3 ]; then
  bad "state.ts has $secure_sites SecureString write sites, expected 3 — new key material is being written; map it in MATERIAL above"
fi

for slot in $discovered_sm $discovered_ssm; do
  if has "$slot" "$CREDENTIALS"; then continue; fi
  [ -n "$(lookup "$slot")" ] || bad "$slot is stored key material with no manifest entry — add it to MATERIAL, or to CREDENTIALS if it is not a key"
done

for env in $ENVS; do
  manifest="$KEYS_DIR/envs/$env.keys.yaml"
  [ -f "$manifest" ] || { bad "no manifest for $env"; continue; }

  aa=$(profile_flag "$env" deploysAccountAbstraction)
  rl=$(profile_flag "$env" requiresRelayer)
  fp=$(profile_flag "$env" feePayment)
  [ -n "$aa$rl$fp" ] || { bad "could not read $env out of env_profile.ts"; continue; }

  expected=""
  while IFS='|' read -r _slot id pred; do
    [ -n "${id:-}" ] || continue
    case "$pred" in
      always)   keep=true ;;
      aa)       [ "$aa" = true ] && keep=true || keep=false ;;
      relayer)  [ "$rl" = true ] && keep=true || keep=false ;;
      feejuice) [ "$fp" = "fee-juice" ] && keep=true || keep=false ;;
      *)        bad "unknown predicate '$pred' for $id"; keep=false ;;
    esac
    $keep && expected="$expected $id"
  done <<EOF
$(printf '%s\n' "$MATERIAL" | awk -F'|' 'NF==3')
EOF
  expected="$(printf '%s\n' $expected $ENCLAVE_IDS | sort -u)"
  actual="$(grep -E '^  - id: ' "$manifest" | awk '{print $3}' | sort)"

  printf '  %-8s aa=%-5s relayer=%-5s fee=%-10s %s declared\n' \
    "$env" "$aa" "$rl" "$fp" "$(printf '%s\n' "$actual" | wc -l | tr -d ' ')"

  for id in $(comm -23 <(printf '%s\n' "$expected") <(printf '%s\n' "$actual")); do
    bad "$env: $id is held on this env but not declared"
  done
  for id in $(comm -13 <(printf '%s\n' "$expected") <(printf '%s\n' "$actual")); do
    if has "$id" "$KNOWN_IDS"; then
      bad "$env: $id is declared but this env's profile gives it no reader — drop it, or correct the predicate"
    else
      bad "$env: $id is not a known key id"
    fi
  done

  dupes="$(printf '%s\n' "$actual" | uniq -d)"
  [ -z "$dupes" ] || bad "$env: duplicate ids: $dupes"
done

# ─────────────────────────────────────────────────────────────────────────────
#  Phase 2 — the platform's rules
# ─────────────────────────────────────────────────────────────────────────────
if [ "$COVERAGE_ONLY" = false ]; then
  echo "── rules"
  if ! command -v terraform >/dev/null 2>&1; then
    bad "terraform not on PATH — rerun with --coverage-only, or install it"
  else
    work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
    if [ -n "${KMS_LOCAL:-}" ]; then
      src="$(cd "$KMS_LOCAL" && pwd)/keygen/modules/registry"
      note "registry module: $src (KMS_LOCAL)"
    else
      ref="$(grep -oE 'kms_ref *= *"[^"]+"' "$KEYS_DIR/main.tf" | grep -oE '"[^"]+"' | tr -d '"')"
      src="git::ssh://git@github.com/aztec-labs-eng/kms.git//keygen/modules/registry?ref=$ref"
      note "registry module: pinned ref $ref"
    fi
    cat > "$work/main.tf" <<EOF
variable "manifest" { type = string }
module "registry" {
  source        = "$src"
  registry_path = var.manifest
}
EOF
    if ! terraform -chdir="$work" init -no-color >/dev/null 2>&1; then
      bad "terraform init failed for $src — set KMS_LOCAL to a kms checkout if you have no git access to the private repo"
    else
      for env in $ENVS; do
        if terraform -chdir="$work" plan -no-color \
             -var="manifest=$KEYS_DIR/envs/$env.keys.yaml" >"$work/$env.log" 2>&1; then
          note "$env: rules pass"
        else
          bad "$env: rules FAIL"
          sed -n '/breaks the signing-key rules/,$p' "$work/$env.log" | sed 's/^/        /' | head -20
        fi
      done
    fi
  fi
fi

echo
if [ "$fail" -eq 0 ]; then echo "OK"; else echo "FAILED"; fi
exit $fail
