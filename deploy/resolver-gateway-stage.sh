#!/usr/bin/env bash
#
# Stages the elastic resolver gateway: builds/pushes the resolver-service image and creates-or-updates
# the Lambda function that serves the ENS CCIP gateway from it. The function lives here rather than in
# Terraform because it needs an image that does not exist at bootstrap time; Terraform provisions
# substrate only (see infra/modules/resolver-gateway). The image is the same one the EC2 watcher runs
# (OXIDE_RESOLVER_MODE=gateway selects the half), so the gateway and watcher can never skew.
#
# Idempotent: a re-run on an unchanged commit skips the build and push, and `update-function-code` on
# the same immutable tag re-resolves the digest.
#
# All inputs arrive via env (the TS step resolves them from SSM + Secrets Manager); diagnostics go to
# stderr. Inputs:
#   DEPLOYMENT_ENV_NAME                     env name (default dev)
#   RESOLVER_SERVICE_URI         ECR repo URI for the resolver-service image
#   FUNCTION_NAME                Lambda function to create/update
#   EXECUTION_ROLE_ARN           execution role passed at create time
#   KMS_KEY_ARN                  app CMK encrypting the function environment. Lambda decrypts it as the execution
#                                role, which is granted decrypt on this key but not on the AWS-managed default
#   SUBNET_IDS SECURITY_GROUP_ID comma-separated subnets + the fleet SG (VPC config)
#   API_ENDPOINT API_EXECUTION_ARN   API Gateway HTTPS base URL — the CloudFront origin, hit directly by the smoke
#                                check so it does not wait for CDN propagation — plus API execution ARN (invoke permission)
#   RESERVED_CONCURRENCY         the spend cap; no default — the tfvar (via SSM) is the single source of truth.
#                                An account whose Lambda concurrency quota admits no reservation (new accounts
#                                start at 10) gets a warning and no cap; the log prints the quota-request command
#                                and the put-function-concurrency command to run when the increase lands.
#   DEPLOY_LOCK_BUCKET           existing manifest bucket for deployment serialization
#   SECRET_ID_PRIVATE_KEY SECRET_ID_DB_URL SECRET_ID_REDIS_URL
#                                secret NAMES the function resolves at cold start (never values —
#                                values in function config would be readable via GetFunctionConfiguration)
#   OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS OXIDE_RESOLVER_ADDRESS OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS
#   OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS
#                                the version-independent resolver env
#   MEMORY_SIZE_MB               default 10240 (6 vCPU; the proving budget). New AWS accounts cap Lambda
#                                memory at 3008 MB until a Service Quotas increase; configuration updates
#                                fail above that cap until the increase lands. An account still waiting on
#                                the increase can deploy with MEMORY_SIZE_MB=3008 PROVER_THREADS=2
#   TIMEOUT_S                    default 30 (the HTTP API ceiling)
#   PROVER_THREADS               default 6 (one per vCPU at the configured memory, rounded up)
#   FORCE                        "true" rebuilds + re-pushes under a fresh tag

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=services/aws/lib.sh
source "${REPO_ROOT}/deploy/services/aws/lib.sh"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
FORCE="${FORCE:-false}"
MEMORY_SIZE_MB="${MEMORY_SIZE_MB:-10240}"
TIMEOUT_S="${TIMEOUT_S:-30}"
PROVER_THREADS="${PROVER_THREADS:-6}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

for var in RESOLVER_SERVICE_URI FUNCTION_NAME EXECUTION_ROLE_ARN KMS_KEY_ARN SUBNET_IDS SECURITY_GROUP_ID \
  API_ENDPOINT API_EXECUTION_ARN RESERVED_CONCURRENCY DEPLOY_LOCK_BUCKET SECRET_ID_PRIVATE_KEY SECRET_ID_DB_URL SECRET_ID_REDIS_URL \
  OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS OXIDE_RESOLVER_ADDRESS OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS \
  OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS; do
  [ -n "${!var:-}" ] || oxide::die "resolver-gateway-stage: missing required env ${var}."
done
for t in aws docker jq git curl; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done

# Serialize image staging and function updates in the existing manifest bucket.
RUN_TMP="$(mktemp -d)"
RUN_ID="${DEPLOYMENT_ENV_NAME}-$(date +%s)-$$-${RANDOM}"
LOCK_KEY=resolver-gateway/deploy-lock
LOCK_HELD=false
oxide::release_lock() {
  local status=$?
  if [ "$LOCK_HELD" = true ]; then
    if aws s3api get-object --bucket "$DEPLOY_LOCK_BUCKET" --key "$LOCK_KEY" "$RUN_TMP/lock.json" >/dev/null; then
      if [ "$(jq -r '.run_id' "$RUN_TMP/lock.json")" = "$RUN_ID" ]; then
        aws s3api delete-object --bucket "$DEPLOY_LOCK_BUCKET" --key "$LOCK_KEY" >/dev/null || status=1
      else
        oxide::log "Deploy lock owner changed. The script will not delete it."
        status=1
      fi
    else
      oxide::log "Could not read the deploy lock during release. Inspect it before another deployment."
      status=1
    fi
  fi
  rm -rf "$RUN_TMP"
  exit "$status"
}
trap oxide::release_lock EXIT
jq -n --arg run_id "$RUN_ID" '{run_id: $run_id}' >"$RUN_TMP/lock.json"
if ! aws s3api put-object --bucket "$DEPLOY_LOCK_BUCKET" --key "$LOCK_KEY" \
  --body "$RUN_TMP/lock.json" --if-none-match '*' >/dev/null 2>"$RUN_TMP/lock.err"; then
  cat "$RUN_TMP/lock.err" >&2
  if grep -qE 'PreconditionFailed|ConditionalRequestConflict' "$RUN_TMP/lock.err"; then
    oxide::log "Another deployment holds the lock. Read its run_id with s3api get-object before recovery."
    oxide::log "After confirming that run stopped: aws s3api delete-object --bucket ${DEPLOY_LOCK_BUCKET} --key ${LOCK_KEY}"
  fi
  oxide::die "Could not acquire the deployment lock."
fi
LOCK_HELD=true

# ---------- Build + push ----------

# Tag by deployment env + commit. Same inputs ⇒ same tag ⇒ reuse. FORCE pushes under a fresh tag rather than
# failing on the immutable-tag overwrite.
TAG="${DEPLOYMENT_ENV_NAME}-$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
if [ "$FORCE" = true ] && oxide::ecr_tag_exists "${RESOLVER_SERVICE_URI##*/}" "$TAG"; then
  TAG="${TAG}-$(date +%s)"
  oxide::log "resolver-service image for the commit is already in ECR; --force rebuild under fresh tag ${TAG}."
fi
IMAGE_URI="${RESOLVER_SERVICE_URI}:${TAG}"

# Source-epoch stamps deterministic mtimes so two builds of the same commit match.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$REPO_ROOT" log -1 --format=%ct HEAD 2>/dev/null || echo 0)}"
export SOURCE_DATE_EPOCH

oxide::build_and_push "${REPO_ROOT}/yarn-project/resolver-service/Dockerfile" \
  "$RESOLVER_SERVICE_URI" "$TAG" "$REPO_ROOT"

# ---------- Function env ----------

# Secret NAMES only. The function fetches the values at cold start, so rotation needs no redeploy and
# the key never sits in readable function config.
lambda_env="$(jq -n \
  --arg registry "$OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS" \
  --arg resolver "$OXIDE_RESOLVER_ADDRESS" \
  --arg sipa_factory "$OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS" \
  --arg rpc "$OXIDE_RESOLVER_L1_RPC_URL" \
  --arg tokens "$OXIDE_RESOLVER_DEPOSIT_TOKENS" \
  --arg key_secret "$SECRET_ID_PRIVATE_KEY" \
  --arg db_secret "$SECRET_ID_DB_URL" \
  --arg redis_secret "$SECRET_ID_REDIS_URL" \
  --arg threads "$PROVER_THREADS" \
  --arg otel_endpoint "${OTEL_EXPORTER_OTLP_METRICS_ENDPOINT:-}" \
  --arg otel_attrs "${OTEL_RESOURCE_ATTRIBUTES:-}" \
  '{Variables: ({
      OXIDE_RESOLVER_MODE: "gateway",
      OXIDE_RESOLVER_HTTP_HOST: "127.0.0.1",
      OXIDE_RESOLVER_HTTP_PORT: "8081",
      OXIDE_RESOLVER_PROXY_KIND: "cloudfront",
      OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS: $registry,
      OXIDE_RESOLVER_ADDRESS: $resolver,
      OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS: $sipa_factory,
      OXIDE_RESOLVER_L1_RPC_URL: $rpc,
      OXIDE_RESOLVER_DEPOSIT_TOKENS: $tokens,
      OXIDE_RESOLVER_PRIVATE_KEY_SECRET_ID: $key_secret,
      OXIDE_RESOLVER_DB_URL_SECRET_ID: $db_secret,
      OXIDE_RESOLVER_REDIS_URL_SECRET_ID: $redis_secret,
      OXIDE_RESOLVER_PROVER_THREADS: $threads
   }
   + (if $otel_endpoint != "" then {OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: $otel_endpoint} else {} end)
   + (if $otel_attrs != "" then {OTEL_RESOURCE_ATTRIBUTES: $otel_attrs} else {} end))}')"

vpc_config="SubnetIds=${SUBNET_IDS},SecurityGroupIds=${SECURITY_GROUP_ID}"

# ---------- Create or update ----------

if aws lambda get-function --function-name "$FUNCTION_NAME" >/dev/null 2>&1; then
  # get-function succeeds for a function still in Pending (a half-finished earlier run), and Lambda refuses to modify
  # one until it is Active — so settle it before touching the code.
  aws lambda wait function-active-v2 --function-name "$FUNCTION_NAME"

  oxide::log "== Update ${FUNCTION_NAME} code -> ${TAG} =="
  oxide::with_retry aws lambda update-function-code \
    --function-name "$FUNCTION_NAME" --image-uri "$IMAGE_URI" >/dev/null
  aws lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"

  oxide::log "== Update ${FUNCTION_NAME} configuration =="
  oxide::with_retry aws lambda update-function-configuration \
    --function-name "$FUNCTION_NAME" \
    --role "$EXECUTION_ROLE_ARN" \
    --kms-key-arn "$KMS_KEY_ARN" \
    --memory-size "$MEMORY_SIZE_MB" \
    --timeout "$TIMEOUT_S" \
    --vpc-config "$vpc_config" \
    --environment "$lambda_env" >/dev/null
  aws lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"
else
  oxide::log "== Create ${FUNCTION_NAME} from ${IMAGE_URI} =="
  oxide::with_retry aws lambda create-function \
    --function-name "$FUNCTION_NAME" \
    --package-type Image \
    --code "ImageUri=${IMAGE_URI}" \
    --role "$EXECUTION_ROLE_ARN" \
    --kms-key-arn "$KMS_KEY_ARN" \
    --memory-size "$MEMORY_SIZE_MB" \
    --timeout "$TIMEOUT_S" \
    --vpc-config "$vpc_config" \
    --environment "$lambda_env" >/dev/null
  aws lambda wait function-active-v2 --function-name "$FUNCTION_NAME"
fi

# The spend cap. Set after the function exists so a create failure never leaves an unbounded function. Only the
# account-quota refusal is tolerated: the function then runs uncapped until the quota increase lands.
oxide::log "== Reserve concurrency ${RESERVED_CONCURRENCY} =="
applied_concurrency="$RESERVED_CONCURRENCY"
if ! reserve_err="$(aws lambda put-function-concurrency \
    --function-name "$FUNCTION_NAME" \
    --reserved-concurrent-executions "$RESERVED_CONCURRENCY" 2>&1 >/dev/null)"; then
  if printf '%s' "$reserve_err" | grep -q 'InvalidParameterValueException' \
    && printf '%s' "$reserve_err" | grep -qi 'UnreservedConcurrentExecution'; then
    applied_concurrency="none"
    oxide::log "  WARNING: the account's Lambda concurrency quota admits no reservation; ${FUNCTION_NAME} runs with NO spend cap."
    oxide::log "  Request the increase, then set the cap by hand:"
    oxide::log "    aws service-quotas request-service-quota-increase --service-code lambda --quota-code L-B99A9384 --desired-value 1000"
    oxide::log "    aws lambda put-function-concurrency --function-name ${FUNCTION_NAME} --reserved-concurrent-executions ${RESERVED_CONCURRENCY}"
  else
    oxide::die "put-function-concurrency failed: ${reserve_err}"
  fi
fi

# Let the API invoke the function. Already-present is the normal case on a re-run — but Lambda rejects a duplicate
# statement id whatever the rest of the statement says, so a statement left over from a replaced API (whose id matches
# but whose source ARN does not) has to be replaced rather than accepted, or every invoke 403s.
oxide::log "== Allow the HTTP API to invoke ${FUNCTION_NAME} =="
grant_invoke() {
  aws lambda add-permission \
    --function-name "$FUNCTION_NAME" \
    --statement-id apigateway-invoke \
    --action lambda:InvokeFunction \
    --principal apigateway.amazonaws.com \
    --source-arn "${API_EXECUTION_ARN}/*/*" >/dev/null 2>&1
}
if ! grant_invoke; then
  policy="$(aws lambda get-policy --function-name "$FUNCTION_NAME" --query 'Policy' --output text 2>/dev/null || true)"
  if printf '%s' "$policy" | grep -qF "${API_EXECUTION_ARN}/"; then
    oxide::log "  invoke permission already present."
  else
    oxide::log "  existing apigateway-invoke statement does not reference ${API_EXECUTION_ARN}; replacing it."
    aws lambda remove-permission --function-name "$FUNCTION_NAME" --statement-id apigateway-invoke >/dev/null
    grant_invoke || oxide::die "could not grant the HTTP API invoke permission on ${FUNCTION_NAME}."
  fi
fi

# ---------- Smoke ----------

oxide::log "== Smoke ${API_ENDPOINT%/}/health =="
oxide::with_retry curl -sf "${API_ENDPOINT%/}/health" >/dev/null \
  || oxide::die "gateway /health did not come up at ${API_ENDPOINT%/}/health."

oxide::log "Done. function=${FUNCTION_NAME} tag=${TAG} concurrency=${applied_concurrency}"
