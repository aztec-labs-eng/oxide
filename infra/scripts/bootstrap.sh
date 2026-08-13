#!/usr/bin/env bash
#
# Bring up (or re-apply) the oxide-infra account bootstrap for one deployment env.
#
# The state backend (bucket + KMS key) belongs to scripts/state-backend.sh, which this script calls
# first. So there is one path, not two: the bucket always exists before init, the root always inits
# against S3, and no state ever lives on a laptop. It also means `terraform destroy` on this root
# completes — it no longer manages the storage it writes to.
#
# Bootstrap mutates IAM, so it is hand-run by an SSO Admin and never by a
# workflow. This script is that hand-run, made repeatable — it does not seed the
# secret values or the deployment-env manifest object (those are out-of-band; see
# bootstrap/README.md "Seed the secret values"), and it prints the next steps at
# the end.
#
# Usage:
#   scripts/bootstrap.sh [--yes]
#
#     --yes   skip the typed confirmation (Terraform still applies a saved plan)
#
# Environment overrides:
#   DEPLOYMENT_ENV_NAME      env to bring up (selects bootstrap/deployment-envs/<deployment-env>.tfvars)  (default: dev)
#   AWS_PROFILE   AWS profile / SSO session                             (default: inherited)
#
# account_id, region, and ec2_key_name are read from the selected tfvars so this
# stays in sync with what Terraform applies.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BOOTSTRAP_DIR="$REPO_ROOT/bootstrap"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
AUTO_YES=false
[ "${1:-}" = "--yes" ] && AUTO_YES=true

TFVARS="$BOOTSTRAP_DIR/deployment-envs/${DEPLOYMENT_ENV_NAME}.tfvars"

die() { echo "ERROR: $*" >&2; exit 1; }

# Pull a scalar value out of the tfvars file (handles `key = "value"`).
tfvar() {
  grep -E "^[[:space:]]*$1[[:space:]]*=" "$TFVARS" | head -1 \
    | sed -E "s/^[^=]*=[[:space:]]*\"?([^\"]*)\"?[[:space:]]*\$/\1/"
}

# ---------- Preflight ----------

command -v aws       >/dev/null 2>&1 || die "aws CLI not found on PATH."
command -v terraform >/dev/null 2>&1 || die "terraform not found on PATH."
[ -d "$BOOTSTRAP_DIR" ]              || die "bootstrap dir not found: $BOOTSTRAP_DIR"
[ -f "$TFVARS" ]                     || die "tfvars not found: $TFVARS (set DEPLOYMENT_ENV_NAME)."

ACCOUNT_ID="$(tfvar account_id)"
REGION="$(tfvar region)"
EC2_KEY="$(tfvar ec2_key_name)"
export AWS_REGION="$REGION"

[ -n "$ACCOUNT_ID" ] || die "could not read account_id from $TFVARS"
[ -n "$EC2_KEY" ]    || die "could not read ec2_key_name from $TFVARS"

STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"
STATE_KEY="oxide-infra/${DEPLOYMENT_ENV_NAME}/terraform.tfstate"

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but ${TFVARS} targets ${ACCOUNT_ID}."

# ---------- State backend (create if absent, then verify) ----------

DEPLOYMENT_ENV_NAME="$DEPLOYMENT_ENV_NAME" "$SCRIPT_DIR/state-backend.sh"

cd "$BOOTSTRAP_DIR"

cat <<EOF

oxide-infra bootstrap
  env            : ${DEPLOYMENT_ENV_NAME}
  account        : ${ACTUAL_ACCOUNT}
  region         : ${REGION}
  terraform      : $(terraform version | head -1)
  state          : s3://${STATE_BUCKET}/${STATE_KEY}
  ec2 key pair   : ${EC2_KEY}

EOF

# ---------- Prepare backend + init ----------

# The backend block omits bucket/key/region so it can't name the wrong deployment env; they come from the tfvars above.
BACKEND_ARGS=(
  -backend-config="bucket=${STATE_BUCKET}"
  -backend-config="key=${STATE_KEY}"
  -backend-config="region=${REGION}"
)

# -reconfigure so a backend cached from another deployment env is replaced rather than migrated onto
# this one. Every env shares the root directory and differs only in these three values.
terraform init -input=false -reconfigure "${BACKEND_ARGS[@]}" >/dev/null

# ---------- Plan ----------

echo "== Plan =="
terraform plan -input=false -var-file="deployment-envs/${DEPLOYMENT_ENV_NAME}.tfvars" -out=tfplan

# ---------- Confirm ----------

if [ "$AUTO_YES" != "true" ]; then
  echo
  read -r -p "Apply this plan to account ${ACTUAL_ACCOUNT}? Type '${DEPLOYMENT_ENV_NAME}' to proceed: " reply
  [ "$reply" = "$DEPLOYMENT_ENV_NAME" ] || { rm -f tfplan; die "aborted (got '${reply}')."; }
fi

# ---------- Ensure the EC2 key pair exists (referenced by the launch template) ----------

if aws ec2 describe-key-pairs --key-names "$EC2_KEY" >/dev/null 2>&1; then
  echo "key pair ${EC2_KEY}: exists"
else
  pem="$HOME/.ssh/${EC2_KEY}.pem"
  [ -e "$pem" ] && die "key pair ${EC2_KEY} is missing in AWS but ${pem} already exists locally; resolve by hand to avoid clobbering it."
  mkdir -p "$HOME/.ssh"
  aws ec2 create-key-pair --key-name "$EC2_KEY" --query KeyMaterial --output text > "$pem"
  chmod 600 "$pem"
  echo "key pair ${EC2_KEY}: created, private key at ${pem}"
fi

# ---------- Apply ----------

echo "== Apply =="
terraform apply -input=false tfplan
rm -f tfplan

# ---------- Next steps ----------

cat <<EOF

Bootstrap apply complete for '${DEPLOYMENT_ENV_NAME}'.

Next steps (out-of-band, see bootstrap/README.md):
  1. Seed the secret values:
       aws secretsmanager put-secret-value --secret-id oxide/${DEPLOYMENT_ENV_NAME}/portal-deployer-key --secret-string '0x<32-byte-hex>'
       aws secretsmanager put-secret-value --secret-id oxide/${DEPLOYMENT_ENV_NAME}/l1-rpc-url        --secret-string 'https://<provider>/<api-key>'
       aws secretsmanager put-secret-value --secret-id oxide/${DEPLOYMENT_ENV_NAME}/etherscan-api-key --secret-string '<etherscan-v2-api-key>'
       aws secretsmanager put-secret-value --secret-id oxide/${DEPLOYMENT_ENV_NAME}/prover-node-url \\
         --secret-string 'https://<prover-node-rpc>'  # optional early withdrawal proofs
  2. Seed the deployment-env manifest object:
       echo '{"schemaVersion":"3","versions":{}}' | aws s3 cp - s3://oxide-deployment-env-manifest-${DEPLOYMENT_ENV_NAME}/${DEPLOYMENT_ENV_NAME}.json \\
         --content-type application/json --sse aws:kms --sse-kms-key-id alias/oxide-${DEPLOYMENT_ENV_NAME}
  3. Enable plan-only CI: add repo variable AWS_ACCOUNT_ID = ${ACCOUNT_ID}.
EOF
