#!/usr/bin/env bash
#
# Bring up (or re-apply) the oxide-infra account bootstrap for one deployment env.
#
# This root creates the S3 bucket that will eventually hold its own Terraform
# state, so the very first apply runs against LOCAL state and is then migrated
# into the bucket. This script detects which case it's in by checking whether the
# remote state object already exists:
#
#   first-time : local apply  ->  back up local state  ->  migrate to S3
#   re-apply   : plan + apply against the existing S3 backend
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

# Pull a scalar value out of the tfvars file (handles `key = "value"`, strips trailing # comments).
tfvar() {
  grep -E "^[[:space:]]*$1[[:space:]]*=" "$TFVARS" | head -1 \
    | sed -E "s/[[:space:]]+#.*\$//" \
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

# ---------- Phase detection (does remote state already exist?) ----------

if aws s3api head-object --bucket "$STATE_BUCKET" --key "$STATE_KEY" >/dev/null 2>&1; then
  PHASE=reapply
else
  PHASE=firsttime
fi

cd "$BOOTSTRAP_DIR"

cat <<EOF

oxide-infra bootstrap
  env            : ${DEPLOYMENT_ENV_NAME}
  account        : ${ACTUAL_ACCOUNT}
  region         : ${REGION}
  terraform      : $(terraform version | head -1)
  mode           : ${PHASE}$( [ "$PHASE" = firsttime ] && echo "  (local apply -> migrate state to s3://${STATE_BUCKET})" )
  state          : s3://${STATE_BUCKET}/${STATE_KEY}
  ec2 key pair   : ${EC2_KEY}

EOF

# ---------- Prepare backend + init ----------

# The backend template omits bucket/key/region so it can't name the wrong deployment env; they come from the tfvars above.
BACKEND_ARGS=(
  -backend-config="bucket=${STATE_BUCKET}"
  -backend-config="key=${STATE_KEY}"
  -backend-config="region=${REGION}"
)

if [ "$PHASE" = "firsttime" ]; then
  # Start from local state — the backend bucket doesn't exist yet.
  rm -f backend.s3.tf
  terraform init -input=false >/dev/null
else
  # Re-apply: refresh the active backend file from the committed template, then init against S3.
  # -reconfigure so a backend cached from another deployment env is replaced rather than migrated onto this one.
  cp backend.s3.tf.disabled backend.s3.tf
  terraform init -input=false -reconfigure "${BACKEND_ARGS[@]}" >/dev/null
fi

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

# ---------- First-time only: back up local state, then migrate to S3 ----------

if [ "$PHASE" = "firsttime" ]; then
  backup="$HOME/oxide-infra-bootstrap-${DEPLOYMENT_ENV_NAME}-$(date -u +%Y%m%dT%H%M%SZ).tfstate.bak"
  cp terraform.tfstate "$backup"
  echo "local state backed up to ${backup}"

  echo "== Migrate state to S3 =="
  cp backend.s3.tf.disabled backend.s3.tf
  terraform init -migrate-state -force-copy -input=false "${BACKEND_ARGS[@]}"

  echo "== Verify (expect no changes) =="
  rc=0
  terraform plan -input=false -detailed-exitcode -var-file="deployment-envs/${DEPLOYMENT_ENV_NAME}.tfvars" >/dev/null || rc=$?
  case "$rc" in
    0) echo "  clean — state is in S3 and matches the config." ;;
    2) echo "  WARNING: post-migration plan shows drift; inspect with 'terraform plan' before trusting the backend." ;;
    *) echo "  WARNING: post-migration plan errored (exit ${rc}); inspect with 'terraform plan'." ;;
  esac
  echo "Remove the local terraform.tfstate* only after confirming the S3 copy is healthy (backup kept at ${backup})."
fi

# ---------- Next steps ----------

cat <<EOF

Bootstrap apply complete for '${DEPLOYMENT_ENV_NAME}'.

Next steps (out-of-band, see bootstrap/README.md):
  1. Seed the secret values:
       aws secretsmanager put-secret-value --secret-id oxide/${DEPLOYMENT_ENV_NAME}/portal-deployer-key --secret-string '0x<32-byte-hex>'
       aws secretsmanager put-secret-value --secret-id oxide/${DEPLOYMENT_ENV_NAME}/l1-rpc-url         --secret-string 'https://<provider>/<api-key>'
       aws secretsmanager put-secret-value --secret-id oxide/${DEPLOYMENT_ENV_NAME}/l1-metrics-rpc-url --secret-string 'https://<provider>/<api-key>'
       aws secretsmanager put-secret-value --secret-id oxide/${DEPLOYMENT_ENV_NAME}/etherscan-api-key --secret-string '<etherscan-v2-api-key>'
       aws secretsmanager put-secret-value --secret-id oxide/${DEPLOYMENT_ENV_NAME}/aztec-node-api-key --secret-string '<aztec-node-api-key>'
       aws secretsmanager put-secret-value --secret-id oxide/${DEPLOYMENT_ENV_NAME}/prover-node-url \\
         --secret-string 'https://<prover-node-rpc>'  # optional early withdrawal proofs
  2. Seed the deployment-env manifest object:
       echo '{"schemaVersion":"4","deployments":[]}' | aws s3 cp - s3://oxide-deployment-env-manifest-${DEPLOYMENT_ENV_NAME}/${DEPLOYMENT_ENV_NAME}.v4.json \\
         --content-type application/json --sse aws:kms --sse-kms-key-id alias/oxide-${DEPLOYMENT_ENV_NAME}
  3. Enable plan-only CI: add repo variable AWS_ACCOUNT_ID = ${ACCOUNT_ID}.
EOF
