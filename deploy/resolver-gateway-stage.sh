#!/usr/bin/env bash
#
# Stages one resolver-service Lambda: builds/pushes the image and creates-or-updates the function that
# runs it. The function lives here rather than in Terraform because it needs an image that does not
# exist at bootstrap time; Terraform provisions substrate only (see infra/modules/resolver-gateway).
# The image is the same one the EC2 watcher runs (OXIDE_RESOLVER_MODE selects the half), so the halves
# can never skew.
#
# Two invocations stage two functions from one image:
#   MODE=gateway (default)  the ENS CCIP gateway behind the HTTP API
#   MODE=prover             the SQS-fed filler of the interim proof cache, with an event source mapping
#                           instead of an API integration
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
#   MODE                         gateway (default) or prover; sets OXIDE_RESOLVER_MODE and selects the wiring below
#   API_ENDPOINT API_EXECUTION_ARN   gateway mode only: API Gateway HTTPS base URL — the CloudFront origin, hit
#                                directly by the smoke check so it does not wait for CDN propagation — plus API
#                                execution ARN (invoke permission)
#   OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL   proof-cache job queue. Unset disables the cache; required in prover mode
#   EVENT_SOURCE_QUEUE_ARN       prover mode: queue the function reads. Creates or updates the mapping idempotently
#   EVENT_SOURCE_MAX_CONCURRENCY prover mode: maximum concurrent invocations the mapping drives (default 8)
#   RESERVED_CONCURRENCY         the spend cap. Gateway mode has no default; prover mode defaults to 8
#   SKIP_RESERVED_CONCURRENCY    "true" stages the function without the spend cap. Only for an account that still
#                                waits on the account-concurrency quota increase (new accounts start at 10, which
#                                admits no reservation at all). Set the cap by hand when the increase lands:
#                                  aws lambda put-function-concurrency --function-name <fn> \
#                                    --reserved-concurrent-executions <n>
#   SECRET_ID_PRIVATE_KEY SECRET_ID_DB_URL [SECRET_ID_REDIS_URL]
#                                secret NAMES the function resolves at cold start (never values —
#                                values in function config would be readable via GetFunctionConfiguration).
#                                The cache URL is required in gateway mode only: the prover serves no client traffic
#   OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS
#   OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS
#                                the version-independent resolver env
#   MEMORY_SIZE_MB               gateway default 3008; prover default 3008 (~1.7 vCPU). New AWS accounts cap
#                                Lambda memory at 3008 MB until a quota increase
#   TIMEOUT_S                    gateway default 30 (the HTTP API ceiling); prover default 60
#   PROVER_THREADS               gateway default 2; prover default 2
#   FORCE                        "true" rebuilds + re-pushes under a fresh tag

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=services/aws/lib.sh
source "${REPO_ROOT}/deploy/services/aws/lib.sh"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
FORCE="${FORCE:-false}"
MODE="${MODE:-gateway}"
TIMEOUT_S="${TIMEOUT_S:-30}"  # gateway; prover mode overrides below
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

case "$MODE" in
  gateway | prover) ;;
  *) oxide::die "resolver-gateway-stage: MODE must be gateway or prover (got '${MODE}')." ;;
esac

if [ "$MODE" = prover ]; then
  # Two proofs per job at ~1.7 vCPU, plus registry reads; the queue visibility timeout (360 s) is six times this.
  TIMEOUT_S="${TIMEOUT_S:-60}"
  MEMORY_SIZE_MB="${MEMORY_SIZE_MB:-3008}"
  PROVER_THREADS="${PROVER_THREADS:-2}"
  RESERVED_CONCURRENCY="${RESERVED_CONCURRENCY:-8}"
  EVENT_SOURCE_MAX_CONCURRENCY="${EVENT_SOURCE_MAX_CONCURRENCY:-8}"
else
  MEMORY_SIZE_MB="${MEMORY_SIZE_MB:-3008}"
  PROVER_THREADS="${PROVER_THREADS:-2}"
fi

required=(RESOLVER_SERVICE_URI FUNCTION_NAME EXECUTION_ROLE_ARN KMS_KEY_ARN SUBNET_IDS SECURITY_GROUP_ID
  SECRET_ID_PRIVATE_KEY SECRET_ID_DB_URL
  OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS
  OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS)
if [ "$MODE" = gateway ]; then
  # The gateway answers client traffic: it needs the API to invoke it and the shared limiter to bucket by.
  required+=(API_ENDPOINT API_EXECUTION_ARN RESERVED_CONCURRENCY SECRET_ID_REDIS_URL)
else
  # The prover is fed by the queue and answers nobody: no API, no limiter.
  required+=(EVENT_SOURCE_QUEUE_ARN OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL)
fi
for var in "${required[@]}"; do
  [ -n "${!var:-}" ] || oxide::die "resolver-gateway-stage: missing required env ${var}."
done
for t in aws docker jq git curl; do
  command -v "$t" >/dev/null 2>&1 || oxide::die "${t} not found on PATH."
done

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
  --arg registry "$OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS" \
  --arg sipa_factory "$OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS" \
  --arg rpc "$OXIDE_RESOLVER_L1_RPC_URL" \
  --arg tokens "$OXIDE_RESOLVER_DEPOSIT_TOKENS" \
  --arg key_secret "$SECRET_ID_PRIVATE_KEY" \
  --arg db_secret "$SECRET_ID_DB_URL" \
  --arg redis_secret "${SECRET_ID_REDIS_URL:-}" \
  --arg threads "$PROVER_THREADS" \
  --arg mode "$MODE" \
  --arg queue_url "${OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL:-}" \
  --arg registry_start_block "${OXIDE_RESOLVER_REGISTRY_START_BLOCK:-}" \
  --arg otel_endpoint "${OTEL_EXPORTER_OTLP_METRICS_ENDPOINT:-}" \
  --arg otel_attrs "${OTEL_RESOURCE_ATTRIBUTES:-}" \
  '{Variables: ({
      OXIDE_RESOLVER_MODE: $mode,
      OXIDE_RESOLVER_HTTP_HOST: "127.0.0.1",
      OXIDE_RESOLVER_HTTP_PORT: "8081",
      OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS: $registry,
      OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS: $sipa_factory,
      OXIDE_RESOLVER_L1_RPC_URL: $rpc,
      OXIDE_RESOLVER_DEPOSIT_TOKENS: $tokens,
      OXIDE_RESOLVER_PRIVATE_KEY_SECRET_ID: $key_secret,
      OXIDE_RESOLVER_DB_URL_SECRET_ID: $db_secret,
      OXIDE_RESOLVER_PROVER_THREADS: $threads
   }
   # Only the gateway sits behind CloudFront and rate-limits; the prover takes no client traffic.
   + (if $mode == "gateway" then {OXIDE_RESOLVER_PROXY_KIND: "cloudfront"} else {} end)
   # The Lambda Web Adapter only fails an invocation for statuses named here; with the default (none) a 5xx from
   # /events would look like a success to the event source mapping, which would then delete the job. The prover
   # depends on that failure for its SQS retries and its dead-letter queue. Never set for the gateway: its error
   # bodies are ordinary JSON 4xx/5xx responses, and failing the invocation would turn them into 502s.
   + (if $mode == "prover" then {AWS_LWA_ERROR_STATUS_CODES: "500-599"} else {} end)
   + (if $redis_secret != "" then {OXIDE_RESOLVER_REDIS_URL_SECRET_ID: $redis_secret} else {} end)
   + (if $queue_url != "" then {OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL: $queue_url} else {} end)
   + (if $registry_start_block != "" then {OXIDE_RESOLVER_REGISTRY_START_BLOCK: $registry_start_block} else {} end)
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

# The spend cap. Set after the function exists so a create failure never leaves an unbounded function.
if [ "${SKIP_RESERVED_CONCURRENCY:-false}" = true ]; then
  oxide::log "== SKIPPING reserved concurrency — the function has NO spend cap; set it by hand (see header) =="
else
  oxide::log "== Reserve concurrency ${RESERVED_CONCURRENCY} =="
  aws lambda put-function-concurrency \
    --function-name "$FUNCTION_NAME" \
    --reserved-concurrent-executions "$RESERVED_CONCURRENCY" >/dev/null
fi

if [ "$MODE" = prover ]; then
  # ---------- Event source ----------
  #
  # Batch size 1: one job per invocation, so a failed proof retries exactly the job that failed. The maximum
  # concurrency bounds what the queue can drive independently of the function's own reservation.
  oxide::log "== Wire ${FUNCTION_NAME} to ${EVENT_SOURCE_QUEUE_ARN} =="
  mapping_uuid="$(aws lambda list-event-source-mappings \
    --function-name "$FUNCTION_NAME" --event-source-arn "$EVENT_SOURCE_QUEUE_ARN" \
    --query 'EventSourceMappings[0].UUID' --output text 2>/dev/null || echo None)"
  if [ "$mapping_uuid" = None ] || [ -z "$mapping_uuid" ]; then
    oxide::with_retry aws lambda create-event-source-mapping \
      --function-name "$FUNCTION_NAME" \
      --event-source-arn "$EVENT_SOURCE_QUEUE_ARN" \
      --batch-size 1 \
      --scaling-config "MaximumConcurrency=${EVENT_SOURCE_MAX_CONCURRENCY}" >/dev/null
  else
    oxide::with_retry aws lambda update-event-source-mapping \
      --uuid "$mapping_uuid" \
      --batch-size 1 \
      --scaling-config "MaximumConcurrency=${EVENT_SOURCE_MAX_CONCURRENCY}" >/dev/null
  fi

  oxide::log "Done. function=${FUNCTION_NAME} mode=prover tag=${TAG} concurrency=${RESERVED_CONCURRENCY}"
  exit 0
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

oxide::log "Done. function=${FUNCTION_NAME} mode=gateway tag=${TAG} concurrency=${RESERVED_CONCURRENCY}"
