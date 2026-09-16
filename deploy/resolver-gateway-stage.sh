#!/usr/bin/env bash
#
# Stages the elastic resolver gateway: builds/pushes the resolver-service image, creates-or-updates the Lambda
# function, then publishes a version and cuts the `live` alias over to it. The function lives here rather than in
# Terraform because it needs an image that does not exist at bootstrap time; Terraform provisions substrate only
# (see infra/modules/resolver-gateway). The image is the same one the EC2 watcher runs (OXIDE_RESOLVER_MODE=gateway
# selects the half), so the gateway and watcher can never skew.
#
# Bootstrap preserves serving $LATEST. Complete the Terraform routing migration before normal staging.
# Interrupted cutovers need operator inspection before retry. See engineering-design-docs/resolver_gateway.md.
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
#   RESERVED_CONCURRENCY         the spend cap; no default — the tfvar (via SSM) is the single source of truth.
#                                An account whose Lambda concurrency quota admits no reservation (new accounts
#                                start at 10) gets a warning and no cap; the log prints the quota-request command
#                                and the put-function-concurrency command to run when the increase lands.
#   PROVISIONED_CONCURRENCY      pool size for each served version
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
#   BOOTSTRAP_ALIAS             "true" prepares the alias before the Terraform routing switch
#   FORCE                        "true" rebuilds + re-pushes under a fresh tag

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=services/aws/lib.sh
source "${REPO_ROOT}/deploy/services/aws/lib.sh"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
FORCE="${FORCE:-false}"
BOOTSTRAP_ALIAS="${BOOTSTRAP_ALIAS:-false}"
MEMORY_SIZE_MB="${MEMORY_SIZE_MB:-10240}"
TIMEOUT_S="${TIMEOUT_S:-30}"
PROVER_THREADS="${PROVER_THREADS:-6}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

for var in RESOLVER_SERVICE_URI FUNCTION_NAME EXECUTION_ROLE_ARN KMS_KEY_ARN SUBNET_IDS SECURITY_GROUP_ID \
  API_ENDPOINT API_EXECUTION_ARN API_INTEGRATION_ID RESERVED_CONCURRENCY PROVISIONED_CONCURRENCY \
  SECRET_ID_PRIVATE_KEY SECRET_ID_DB_URL SECRET_ID_REDIS_URL \
  OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS OXIDE_RESOLVER_ADDRESS OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS \
  OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS; do
  [ -n "${!var:-}" ] || oxide::die "resolver-gateway-stage: missing required env ${var}."
done
for t in aws docker jq git curl; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done

ALIAS_NAME="live"
API_ID="${API_EXECUTION_ARN##*:}"

# Run one gateway deployment at a time.
RUN_TMP="$(mktemp -d)"
trap 'rm -rf "$RUN_TMP"' EXIT

integration_uri="$(aws apigatewayv2 get-integration --api-id "$API_ID" --integration-id "$API_INTEGRATION_ID" \
  --query IntegrationUri --output text)"
function_arn="${API_EXECUTION_ARN/:execute-api:/:lambda:}"
function_arn="${function_arn%:*}:function:${FUNCTION_NAME}"
integration_targets_alias=false
[ "$integration_uri" != "${function_arn}:${ALIAS_NAME}" ] || integration_targets_alias=true
if [ "$BOOTSTRAP_ALIAS" != true ] && [ "$integration_targets_alias" != true ]; then
  oxide::die "Run BOOTSTRAP_ALIAS=true, then apply resolver_gateway_use_alias=true before normal staging."
fi
alias_json=""
if ! alias_json="$(aws lambda get-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" 2>"$RUN_TMP/alias.err")"; then
  grep -q 'ResourceNotFoundException' "$RUN_TMP/alias.err" || oxide::die "Could not read the alias: $(cat "$RUN_TMP/alias.err")"
  [ "$BOOTSTRAP_ALIAS" = true ] || oxide::die "Bootstrap the live alias before normal staging."
fi
previous_version="$(printf '%s' "$alias_json" | jq -r '.FunctionVersion // empty')"
previous_revision_id="$(printf '%s' "$alias_json" | jq -r '.RevisionId // empty')"
previous_description="$(printf '%s' "$alias_json" | jq -r '.Description // ""')"
case "$previous_description" in
oxide-pending:*) oxide::die "Unfinished cutover ${previous_description}. Inspect live and follow resolver_gateway.md before retrying." ;;
esac
bootstrap_existing=false
if [ "$BOOTSTRAP_ALIAS" = true ]; then
  if aws lambda get-function --function-name "$FUNCTION_NAME" >/dev/null 2>"$RUN_TMP/function.err"; then
    bootstrap_existing=true
  else
    grep -q 'ResourceNotFoundException' "$RUN_TMP/function.err" || oxide::die "Could not read the function: $(cat "$RUN_TMP/function.err")"
  fi
fi
TAG=bootstrap
applied_concurrency=unchanged
if [ "$bootstrap_existing" != true ]; then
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

DOCKER_DEFAULT_PLATFORM=linux/amd64 oxide::build_and_push "${REPO_ROOT}/yarn-project/resolver-service/Dockerfile" \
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

# ---------- Create or update $LATEST ----------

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

fi

# ---------- Settle $LATEST ----------
aws lambda wait function-active-v2 --function-name "$FUNCTION_NAME"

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

# ---------- Cutover ----------

# Distinguishes "the alias genuinely does not exist yet" (first-ever run: safe, nothing is live) from "get-alias
# errored" (unknown: an unknown serving version is not evidence deletion is safe). Prints the alias's function
# version and returns 0 on success or confirmed absence (empty output); returns 1 without printing on any other
# error, so callers must never delete an allocation when this fails.
oxide::live_version_or_fail() {
  local out err
  if out="$(aws lambda get-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" \
    --query FunctionVersion --output text 2>"$RUN_TMP/get-alias.err")"; then
    printf '%s' "$out"
    return 0
  fi
  err="$(cat "$RUN_TMP/get-alias.err" 2>/dev/null || true)"
  if printf '%s' "$err" | grep -q 'ResourceNotFoundException'; then
    printf ''
    return 0
  fi
  oxide::log "  get-alias ${ALIAS_NAME} errored: ${err}"
  return 1
}

# ---------- Warm the new version's pool ----------

if [ "$BOOTSTRAP_ALIAS" = true ]; then
  oxide::log "Bootstrap uses on-demand invocation. Capacity follows the routing migration."
elif [ "$applied_concurrency" = "none" ]; then
  # Reserved concurrency was skipped above (the account's quota is too low to reserve it, e.g. new accounts
  # default to 10). The default pool needs PROVISIONED_CONCURRENCY (e.g. 14), so allocating a pool here would
  # fail after $LATEST is already mutated. Skip the pool too, the same fallback as the reservation itself: the
  # function serves uncapped and cold until the quota increase lands and a rerun can reserve + warm it.
  oxide::log "== Skipping provisioned concurrency on version ${VERSION}: no reserved concurrency (account quota too low) =="
else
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
  if [ "$new_pc_status" = "NONE" ] || [ "$new_pc_status" = "FAILED" ] || [ "$new_pc_requested" != "$PROVISIONED_CONCURRENCY" ]; then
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
    # traffic to cold. A get-alias ERROR (as opposed to a confirmed-absent alias) is not evidence deletion is
    # safe, so abort without deleting anything on that path.
    if live_now="$(oxide::live_version_or_fail)"; then
      if [ "$live_now" = "$VERSION" ]; then
        oxide::log "  version ${VERSION} is live; keeping its allocation."
      else
        oxide::log "  deleting the allocation."
        aws lambda delete-provisioned-concurrency-config --function-name "$FUNCTION_NAME" --qualifier "$VERSION" >/dev/null 2>&1 || true
      fi
      oxide::die "Pool allocation failed on version ${VERSION}. The live alias is unchanged."
    else
      oxide::die "pool-first warm-up failed on version ${VERSION}, and get-alias ${ALIAS_NAME} errored; refusing to delete any allocation — investigate before rerunning."
    fi
  fi
  oxide::log "  version ${VERSION} pool is READY."
fi

cutover_revision_id=""
if [ "$BOOTSTRAP_ALIAS" = true ] && [ -n "$previous_version" ]; then
  oxide::log "Bootstrap preserves the existing live alias."
elif [ "$previous_version" = "$VERSION" ]; then
  oxide::log "== ${ALIAS_NAME} already points at version ${VERSION}; cutover already done =="
elif [ -z "$previous_version" ]; then
  oxide::log "== Creating alias ${ALIAS_NAME} -> version ${VERSION} (first run) =="
  aws lambda create-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" --function-version "$VERSION" >/dev/null
else
  oxide::log "== Cutting ${ALIAS_NAME} over: ${previous_version} -> ${VERSION} =="
  cutover_revision_id="$(aws lambda update-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" \
    --function-version "$VERSION" --description "oxide-pending:previous=${previous_version},candidate=${VERSION}" \
    --revision-id "$previous_revision_id" --query RevisionId --output text)"

fi

# ---------- Alias-qualified permission ----------
#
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
  if ! grant_invoke "apigateway-invoke" ""; then
    policy="$(aws lambda get-policy --function-name "$FUNCTION_NAME" --query 'Policy' --output text 2>/dev/null || true)"
    if printf '%s' "$policy" | grep -qF "${API_EXECUTION_ARN}/"; then
      oxide::log "  unqualified invoke permission already present."
    else
      # API Gateway was replaced while use_alias=false: the existing statement id names the old API. Remove it
      # and re-add so the new API can invoke $LATEST during the migration window, instead of silently failing.
      oxide::log "  existing apigateway-invoke statement does not reference ${API_EXECUTION_ARN}; replacing it."
      aws lambda remove-permission --function-name "$FUNCTION_NAME" --statement-id apigateway-invoke >/dev/null
      grant_invoke "apigateway-invoke" "" || oxide::die "could not grant the unqualified HTTP API invoke permission on ${FUNCTION_NAME}."
    fi
  fi
fi

if [ "$BOOTSTRAP_ALIAS" = true ]; then
  oxide::with_retry curl -sf "${API_ENDPOINT%/}/health" >/dev/null
  oxide::log "Bootstrap complete. Apply resolver_gateway_use_alias=true, then run normal staging."
  exit 0
fi

# ---------- Smoke, with automatic rollback on failure ----------

oxide::log "== Smoke ${API_ENDPOINT%/}/health =="
if ! oxide::with_retry curl -sf "${API_ENDPOINT%/}/health" >/dev/null; then
  oxide::log "  smoke failed against version ${VERSION}."
  if [ -n "$cutover_revision_id" ]; then
    oxide::log "  rolling ${ALIAS_NAME} back to ${previous_version}."
    aws lambda update-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" \
      --function-version "$previous_version" --description "$previous_description" --revision-id "$cutover_revision_id" >/dev/null
  fi
  if live_now="$(oxide::live_version_or_fail)" && [ "$live_now" != "$VERSION" ]; then
    aws lambda delete-provisioned-concurrency-config --function-name "$FUNCTION_NAME" --qualifier "$VERSION" >/dev/null 2>&1 || true
  fi
  oxide::die "gateway /health did not come up at ${API_ENDPOINT%/}/health on version ${VERSION}. Inspect the live alias before retrying."
fi
oxide::log "  smoke passed on version ${VERSION}."
# ---------- Clean up ----------
# Keep the serving pool. Delete only the previous pool after successful smoke.
live_version="$(oxide::live_version_or_fail)"
if [ -n "$previous_version" ] && [ "$previous_version" != "$live_version" ]; then
  if ! delete_error="$(aws lambda delete-provisioned-concurrency-config --function-name "$FUNCTION_NAME" \
    --qualifier "$previous_version" 2>&1)"; then
    printf '%s' "$delete_error" | grep -q 'ProvisionedConcurrencyConfigNotFoundException' \
      || oxide::die "Could not release the previous pool: ${delete_error}. Inspect live before recovery."
  fi
fi

if [ -n "$cutover_revision_id" ]; then
  aws lambda update-alias --function-name "$FUNCTION_NAME" --name "$ALIAS_NAME" \
    --description "$previous_description" --revision-id "$cutover_revision_id" >/dev/null \
    || oxide::die "Health passed but pending metadata clearance failed. Inspect live before retrying."
fi

if [ "$integration_targets_alias" = true ]; then
  oxide::log "== Integration already targets ${ALIAS_NAME}; removing the legacy unqualified permission (if present) =="
  aws lambda remove-permission --function-name "$FUNCTION_NAME" --statement-id apigateway-invoke >/dev/null 2>&1 || true
fi


oxide::log "Done. function=${FUNCTION_NAME} version=${VERSION} tag=${TAG} reserved=${applied_concurrency} provisioned=${PROVISIONED_CONCURRENCY}"
