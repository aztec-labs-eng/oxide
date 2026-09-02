#!/usr/bin/env bash
#
# Stages the elastic resolver gateway: builds/pushes the resolver-service image, creates-or-updates the Lambda
# function, then publishes a version, warms its provisioned-concurrency pool, and cuts the `live` alias over to it,
# so traffic never reaches a version whose pool is cold. The function lives here rather than in Terraform because it
# needs an image that does not exist at bootstrap time; Terraform provisions substrate only
# (see infra/modules/resolver-gateway). The image is the same one the EC2 watcher runs (OXIDE_RESOLVER_MODE=gateway
# selects the half), so the gateway and watcher can never skew.
#
# Idempotent: a re-run on an unchanged commit skips the build and push, `update-function-code` on the same
# immutable tag re-resolves the digest, and every step below is a no-op or a safe retry when its outcome already
# holds — a rerun after any failure resumes at the incomplete step.
#
# Deploy lock: every run serializes on an S3 conditional put (`If-None-Match: *`) of a lock object under
# `resolver-gateway/deploy-lock` in DEPLOY_LOCK_BUCKET (the deployment-env manifest bucket — already
# deploy-role-writable, so this design needs no new S3 substrate). There is NO automatic steal: a stale lock from a
# crashed run must be removed by hand, only after confirming the run is actually dead. Break-glass:
#   aws s3api delete-object --bucket <DEPLOY_LOCK_BUCKET> --key resolver-gateway/deploy-lock
#
# Manual rollback (after a later successful cleanup has already deleted the old version's pool — the automatic
# smoke-failure rollback below needs none of this, it still has the old pool): pool-first in reverse — warm the old
# version, then move the alias:
#   aws lambda put-provisioned-concurrency-config --function-name <fn> --qualifier <old-version> \
#     --provisioned-concurrent-executions <N>
#   # poll `aws lambda get-provisioned-concurrency-config --function-name <fn> --qualifier <old-version>` for READY
#   aws lambda update-alias --function-name <fn> --name live --function-version <old-version> \
#     --revision-id "$(aws lambda get-alias --function-name <fn> --name live --query RevisionId --output text)"
#
# All inputs arrive via env (the TS step resolves them from SSM + Secrets Manager); diagnostics go to stderr.
# Inputs:
#   DEPLOYMENT_ENV_NAME                     env name (default dev)
#   RESOLVER_SERVICE_URI         ECR repo URI for the resolver-service image
#   FUNCTION_NAME                Lambda function to create/update
#   EXECUTION_ROLE_ARN           execution role passed at create time
#   KMS_KEY_ARN                  app CMK encrypting the function environment. Lambda decrypts it as the execution
#                                role, which is granted decrypt on this key but not on the AWS-managed default
#   SUBNET_IDS SECURITY_GROUP_ID comma-separated subnets + the fleet SG (VPC config)
#   API_ENDPOINT API_EXECUTION_ARN   API Gateway HTTPS base URL — the CloudFront origin, hit directly by the smoke
#                                check so it does not wait for CDN propagation — plus API execution ARN (invoke permission)
#   API_INTEGRATION_ID           the AWS_PROXY integration id. Read with apigatewayv2 get-integration to tell
#                                whether the integration already targets the alias (gates the legacy-permission add/remove)
#   RESERVED_CONCURRENCY         the spend cap; no default — the tfvar (via SSM) is the single source of truth
#   PROVISIONED_CONCURRENCY      pool size (N) allocated on the served version during pool-first cutover; no
#                                default — the tfvar (via SSM) is the single source of truth
#   DEPLOY_LOCK_BUCKET           bucket holding the deploy lock object (the deployment-env manifest bucket)
#   SKIP_RESERVED_CONCURRENCY    "true" stages the function without the spend cap. Only for an account that still
#                                waits on the account-concurrency quota increase (new accounts start at 10, which
#                                admits no reservation at all). Set the cap by hand when the increase lands:
#                                  aws lambda put-function-concurrency --function-name <fn> \
#                                    --reserved-concurrent-executions <n>
#   SECRET_ID_PRIVATE_KEY SECRET_ID_DB_URL SECRET_ID_REDIS_URL
#                                secret NAMES the function resolves at cold start (never values —
#                                values in function config would be readable via GetFunctionConfiguration)
#   OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS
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
  API_ENDPOINT API_EXECUTION_ARN API_INTEGRATION_ID RESERVED_CONCURRENCY PROVISIONED_CONCURRENCY \
  DEPLOY_LOCK_BUCKET SECRET_ID_PRIVATE_KEY SECRET_ID_DB_URL SECRET_ID_REDIS_URL \
  OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS \
  OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS; do
  [ -n "${!var:-}" ] || oxide::die "resolver-gateway-stage: missing required env ${var}."
done
for t in aws docker jq git curl; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done

ALIAS_NAME="live"
LOCK_KEY="resolver-gateway/deploy-lock"
# execute_arn shape: arn:aws:execute-api:<region>:<account>:<api-id>. The api-id is the last colon-delimited field.
API_ID="${API_EXECUTION_ARN##*:}"

# ---------- Deploy lock: no automatic steal ----------

RUN_ID="${DEPLOYMENT_ENV_NAME}-$(date -u +%Y%m%dT%H%M%SZ)-$$-${RANDOM}"
LOCK_HELD=false

oxide::acquire_lock() {
  local body body_file
  body="$(jq -n --arg run_id "$RUN_ID" --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{run_id: $run_id, acquired_at: $ts}')"
  # aws-cli v2 validates --body as a real file path and rejects a /dev/fd/N process substitution, so the body
  # must be a real temp file.
  body_file="$(mktemp)"
  printf '%s' "$body" >"$body_file"
  if aws s3api put-object --bucket "$DEPLOY_LOCK_BUCKET" --key "$LOCK_KEY" \
    --body "$body_file" --if-none-match '*' >/dev/null 2>/tmp/oxide-lock-put.err; then
    rm -f "$body_file"
    LOCK_HELD=true
    oxide::log "== Acquired deploy lock (run ${RUN_ID}) =="
    return 0
  fi
  rm -f "$body_file"
  # Only a conditional-put conflict (If-None-Match: * against an existing object) means another run holds the
  # lock. Any other put failure (credentials, network, missing bucket) is a distinct fault, not a held lock.
  local put_err
  put_err="$(cat /tmp/oxide-lock-put.err 2>/dev/null || true)"
  if ! printf '%s' "$put_err" | grep -qE 'PreconditionFailed|ConditionalRequestConflict'; then
    oxide::log "  put-object: ${put_err}"
    oxide::die "resolver-gateway-stage: could not acquire the deploy lock — put-object failed for a reason other than a held lock (see the error above)."
  fi
  local holder="(could not read the current lock — see the put-object error below)"
  if aws s3api get-object --bucket "$DEPLOY_LOCK_BUCKET" --key "$LOCK_KEY" /tmp/oxide-lock-current.json >/dev/null 2>&1; then
    holder="$(cat /tmp/oxide-lock-current.json)"
  fi
  oxide::log "  put-object: ${put_err}"
  oxide::die "another resolver-gateway-stage run holds the deploy lock: ${holder}. There is NO automatic steal — if that run is confirmed dead, remove the lock by hand: aws s3api delete-object --bucket ${DEPLOY_LOCK_BUCKET} --key ${LOCK_KEY}"
}

# Release deletes the object only after re-reading it and matching this run's id — never a blind delete, so a
# concurrent legitimate owner (should be impossible under the lock, but this is the failsafe) is never clobbered.
oxide::release_lock() {
  [ "$LOCK_HELD" = true ] || return 0
  local current
  if ! current="$(aws s3api get-object --bucket "$DEPLOY_LOCK_BUCKET" --key "$LOCK_KEY" /tmp/oxide-lock-release.json 2>&1)"; then
    oxide::log "  deploy lock already gone; nothing to release."
    LOCK_HELD=false
    return 0
  fi
  local holder_run_id
  holder_run_id="$(jq -r '.run_id' /tmp/oxide-lock-release.json 2>/dev/null || true)"
  if [ "$holder_run_id" = "$RUN_ID" ]; then
    aws s3api delete-object --bucket "$DEPLOY_LOCK_BUCKET" --key "$LOCK_KEY" >/dev/null
    oxide::log "== Released deploy lock (run ${RUN_ID}) =="
  else
    oxide::log "  WARNING: deploy lock is held by a different run (${holder_run_id:-unknown}); not releasing it."
  fi
  LOCK_HELD=false
}
trap oxide::release_lock EXIT

oxide::acquire_lock

# ---------- Build + push (outside the lock's mutation span, but the lock is already held: only the build/push
#             themselves touch nothing mutable). ----------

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
  --arg registry "$OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS" \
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
      OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS: $registry,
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

# ---------- Create or update $LATEST (locked: every $LATEST mutation runs under the deploy lock) ----------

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

# The spend cap, function-wide: it caps provisioned and spillover invocations together. Set after the function exists so a create failure never leaves an unbounded function.
if [ "${SKIP_RESERVED_CONCURRENCY:-false}" = true ]; then
  oxide::log "== SKIPPING reserved concurrency — the function has NO spend cap; set it by hand (see header) =="
else
  oxide::log "== Reserve concurrency ${RESERVED_CONCURRENCY} =="
  aws lambda put-function-concurrency \
    --function-name "$FUNCTION_NAME" \
    --reserved-concurrent-executions "$RESERVED_CONCURRENCY" >/dev/null
fi

# ---------- Settle $LATEST ----------

aws lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"

# ---------- Resolve or publish the version ----------
#
# Reuse an already-published version whose configuration matches $LATEST on EVERY field the stage manages, so a
# rerun (including one resuming after a failure below) never publishes a redundant version.

latest_config="$(aws lambda get-function-configuration --function-name "$FUNCTION_NAME")"

# Canonical fingerprint: CodeSha256, environment variables, memory, timeout, role, KMS key, and VPC config with
# subnet/security-group ids compared as sorted sets — jq -S over a normalized object makes field order and array
# order both irrelevant to the comparison.
oxide::fingerprint() {
  jq -S '{
    codeSha256: .CodeSha256,
    env: (.Environment.Variables // {}),
    memory: .MemorySize,
    timeout: .Timeout,
    role: .Role,
    kms: (.KMSKeyArn // ""),
    subnets: (.VpcConfig.SubnetIds // [] | sort),
    securityGroups: (.VpcConfig.SecurityGroupIds // [] | sort)
  }'
}

latest_fingerprint="$(printf '%s' "$latest_config" | oxide::fingerprint)"

VERSION=""
existing_versions="$(aws lambda list-versions-by-function --function-name "$FUNCTION_NAME" \
  --query 'Versions[?Version!=`$LATEST`]' --output json)"
version_count="$(printf '%s' "$existing_versions" | jq 'length')"
for i in $(seq 0 $((version_count - 1))); do
  candidate="$(printf '%s' "$existing_versions" | jq ".[$i]")"
  candidate_fingerprint="$(printf '%s' "$candidate" | oxide::fingerprint)"
  if [ "$candidate_fingerprint" = "$latest_fingerprint" ]; then
    VERSION="$(printf '%s' "$candidate" | jq -r '.Version')"
    oxide::log "== Reusing published version ${VERSION} (matches \$LATEST's fingerprint) =="
    break
  fi
done
if [ -z "$VERSION" ]; then
  VERSION="$(aws lambda publish-version --function-name "$FUNCTION_NAME" --query Version --output text)"
  oxide::log "== Published new version ${VERSION} =="
fi

# ---------- Warm the new version's pool ----------

new_pc_config="$(aws lambda get-provisioned-concurrency-config --function-name "$FUNCTION_NAME" \
  --qualifier "$VERSION" 2>/dev/null || true)"
if [ -z "$new_pc_config" ]; then
  new_pc_status="NONE"
  new_pc_requested=""
else
  new_pc_status="$(printf '%s' "$new_pc_config" | jq -r '.Status')"
  new_pc_requested="$(printf '%s' "$new_pc_config" | jq -r '.RequestedProvisionedConcurrentExecutions')"
fi
# Put on first allocation, and also when a reused version already has a pool sized to a different N — the READY
# poll below then waits out the resulting IN_PROGRESS just as it does for a fresh allocation.
if [ "$new_pc_status" = "NONE" ] || [ "$new_pc_requested" != "$PROVISIONED_CONCURRENCY" ]; then
  oxide::log "== Warming version ${VERSION}: provisioned concurrency ${PROVISIONED_CONCURRENCY} =="
  aws lambda put-provisioned-concurrency-config --function-name "$FUNCTION_NAME" \
    --qualifier "$VERSION" --provisioned-concurrent-executions "$PROVISIONED_CONCURRENCY" >/dev/null
fi

# Bounded at 10 minutes (60 attempts × 10s). On FAILED or timeout: delete the new allocation and exit non-zero;
# `live` is untouched, so serving is unaffected.
pc_status="IN_PROGRESS"
for _ in $(seq 1 60); do
  pc_status="$(aws lambda get-provisioned-concurrency-config --function-name "$FUNCTION_NAME" \
    --qualifier "$VERSION" --query Status --output text 2>/dev/null || echo IN_PROGRESS)"
  [ "$pc_status" = "READY" ] && break
  [ "$pc_status" = "FAILED" ] && break
  sleep 10
done
if [ "$pc_status" != "READY" ]; then
  oxide::log "  provisioned concurrency on version ${VERSION} did not reach READY (status=${pc_status})."
  # On a rerun where the reused version is already the served one, keep its pool — deleting it would drop live
  # traffic to cold.
  live_now="$(aws lambda get-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" --query FunctionVersion --output text 2>/dev/null || echo "")"
  if [ "$live_now" = "$VERSION" ]; then
    oxide::log "  version ${VERSION} is live; keeping its allocation."
  else
    oxide::log "  deleting the allocation."
    aws lambda delete-provisioned-concurrency-config --function-name "$FUNCTION_NAME" --qualifier "$VERSION" >/dev/null 2>&1 || true
  fi
  oxide::die "pool-first warm-up failed on version ${VERSION}; \$LATEST/live untouched, rerun to resume."
fi
oxide::log "  version ${VERSION} pool is READY."

# ---------- Cutover ----------

previous_version=""
previous_revision_id=""
if alias_json="$(aws lambda get-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" 2>/dev/null)"; then
  previous_version="$(printf '%s' "$alias_json" | jq -r '.FunctionVersion')"
  previous_revision_id="$(printf '%s' "$alias_json" | jq -r '.RevisionId')"
fi

if [ "$previous_version" = "$VERSION" ]; then
  oxide::log "== ${ALIAS_NAME} already points at version ${VERSION}; cutover already done =="
elif [ -z "$previous_version" ]; then
  oxide::log "== Creating alias ${ALIAS_NAME} -> version ${VERSION} (first run) =="
  aws lambda create-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" --function-version "$VERSION" >/dev/null
else
  oxide::log "== Cutting ${ALIAS_NAME} over: ${previous_version} -> ${VERSION} =="
  if ! aws lambda update-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" \
    --function-version "$VERSION" --revision-id "$previous_revision_id" >/dev/null 2>/tmp/oxide-cutover.err; then
    # Should be impossible under the lock. Exit WITHOUT deleting anything — the new allocation may now belong to
    # the serving version, and cleanup is the next successful run's job.
    oxide::log "  cutover CAS conflict: $(cat /tmp/oxide-cutover.err)"
    oxide::die "alias ${ALIAS_NAME} revision changed underneath this locked run (stolen lock?) — refusing to delete any allocation; investigate before rerunning."
  fi
fi

# ---------- Alias-qualified permission ----------
#
# Whether the legacy unqualified statement is still needed depends on what the API integration currently targets —
# read once and reused for both the add here and the cleanup removal below.
integration_uri="$(aws apigatewayv2 get-integration --api-id "$API_ID" --integration-id "$API_INTEGRATION_ID" \
  --query IntegrationUri --output text)"
case "$integration_uri" in
*":${ALIAS_NAME}") integration_targets_alias=true ;;
*) integration_targets_alias=false ;;
esac

oxide::log "== Allow the HTTP API to invoke ${FUNCTION_NAME}:${ALIAS_NAME} =="
grant_invoke() {
  local statement_id="$1" qualifier="$2"
  # botocore rejects an empty --qualifier (min length 1), so pass it only for the alias-qualified statement and
  # omit it entirely for the unqualified (legacy) grant.
  local qualifier_args=()
  [ -n "$qualifier" ] && qualifier_args=(--qualifier "$qualifier")
  aws lambda add-permission \
    --function-name "$FUNCTION_NAME" \
    ${qualifier_args[@]+"${qualifier_args[@]}"} \
    --statement-id "$statement_id" \
    --action lambda:InvokeFunction \
    --principal apigateway.amazonaws.com \
    --source-arn "${API_EXECUTION_ARN}/*/*" >/dev/null 2>&1
}
if ! grant_invoke "apigateway-invoke-live" "$ALIAS_NAME"; then
  policy="$(aws lambda get-policy --function-name "$FUNCTION_NAME" --qualifier "$ALIAS_NAME" --query 'Policy' --output text 2>/dev/null || true)"
  if printf '%s' "$policy" | grep -qF "${API_EXECUTION_ARN}/"; then
    oxide::log "  alias-qualified invoke permission already present."
  else
    oxide::log "  existing apigateway-invoke-live statement does not reference ${API_EXECUTION_ARN}; replacing it."
    aws lambda remove-permission --function-name "$FUNCTION_NAME" --qualifier "$ALIAS_NAME" --statement-id apigateway-invoke-live >/dev/null
    grant_invoke "apigateway-invoke-live" "$ALIAS_NAME" || oxide::die "could not grant the HTTP API invoke permission on ${FUNCTION_NAME}:${ALIAS_NAME}."
  fi
fi

# The legacy unqualified statement is only still needed while the integration itself targets the unqualified
# function (rollout phase 1); once it targets the alias, this is a no-op step and cleanup removes the statement.
if [ "$integration_targets_alias" = false ]; then
  grant_invoke "apigateway-invoke" "" || true
fi

# ---------- Smoke, with automatic rollback on failure ----------

oxide::log "== Smoke ${API_ENDPOINT%/}/health =="
if ! oxide::with_retry curl -sf "${API_ENDPOINT%/}/health" >/dev/null; then
  oxide::log "  smoke failed against version ${VERSION}."
  if [ -n "$previous_version" ] && [ "$previous_version" != "$VERSION" ]; then
    oxide::log "  rolling ${ALIAS_NAME} back to ${previous_version} (its pool is still allocated)."
    current_rev="$(aws lambda get-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" --query RevisionId --output text)"
    aws lambda update-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" \
      --function-version "$previous_version" --revision-id "$current_rev" >/dev/null
  fi
  # Never delete the pool of the version now serving `live`: on a rerun where the reused version already equals
  # `live`, the rollback above is a no-op and this delete would drop live traffic to cold.
  live_now="$(aws lambda get-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" --query FunctionVersion --output text 2>/dev/null || echo "")"
  if [ "$live_now" = "$VERSION" ]; then
    oxide::log "  version ${VERSION} is still live; keeping its allocation."
  else
    oxide::log "  deleting the failed version's provisioned-concurrency allocation."
    aws lambda delete-provisioned-concurrency-config --function-name "$FUNCTION_NAME" --qualifier "$VERSION" >/dev/null 2>&1 || true
  fi
  oxide::die "gateway /health did not come up at ${API_ENDPOINT%/}/health on version ${VERSION}; rolled back."
fi
oxide::log "  smoke passed on version ${VERSION}."

# ---------- Clean up ----------
#
# Re-read `live` under the lock — never delete the allocation of the version it points at. The old pool (if any) is
# only deleted here, after smoke has passed on the new one.
live_version="$(aws lambda get-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" --query FunctionVersion --output text)"

configs_json="$(aws lambda list-provisioned-concurrency-configs --function-name "$FUNCTION_NAME" --output json)"
config_count="$(printf '%s' "$configs_json" | jq '.ProvisionedConcurrencyConfigs | length')"
for i in $(seq 0 $((config_count - 1))); do
  entry_arn="$(printf '%s' "$configs_json" | jq -r ".ProvisionedConcurrencyConfigs[$i].FunctionArn")"
  entry_qualifier="${entry_arn##*:}"
  if [ "$entry_qualifier" != "$live_version" ]; then
    oxide::log "== Deleting provisioned concurrency on version ${entry_qualifier} (live is ${live_version}) =="
    aws lambda delete-provisioned-concurrency-config --function-name "$FUNCTION_NAME" --qualifier "$entry_qualifier" >/dev/null 2>&1 || true
  fi
done

if [ "$integration_targets_alias" = true ]; then
  oxide::log "== Integration already targets ${ALIAS_NAME}; removing the legacy unqualified permission (if present) =="
  aws lambda remove-permission --function-name "$FUNCTION_NAME" --statement-id apigateway-invoke >/dev/null 2>&1 || true
fi

oxide::release_lock

oxide::log "Done. function=${FUNCTION_NAME} version=${VERSION} tag=${TAG} reserved=${RESERVED_CONCURRENCY} provisioned=${PROVISIONED_CONCURRENCY}"
