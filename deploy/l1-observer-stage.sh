#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
source "${REPO_ROOT}/deploy/services/aws/lib.sh"

for variable in DEPLOYMENT_ENV_NAME EXECUTION_ROLE_ARN FUNCTION_NAME IMAGE_URI KMS_KEY_ARN MANIFEST_URL OTEL_ENDPOINT SECURITY_GROUP_ID SUBNET_IDS; do
  [ -n "${!variable:-}" ] || oxide::die "l1-observer-stage: missing ${variable}."
done

for tool in aws docker git jq; do
  command -v "${tool}" >/dev/null 2>&1 || oxide::die "${tool} not found on PATH."
done

export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_PAGER=""

TAG="${DEPLOYMENT_ENV_NAME}-$(git -C "${REPO_ROOT}" rev-parse --short HEAD)"
IMAGE="${IMAGE_URI}:${TAG}"

if ! oxide::ecr_tag_exists "${IMAGE_URI##*/}" "${TAG}"; then
  oxide::build_and_push "${REPO_ROOT}/yarn-project/l1-observer/Dockerfile" "${IMAGE_URI}" "${TAG}" "${REPO_ROOT}"
fi

environment="$(jq -n \
  --arg manifest "${MANIFEST_URL}" \
  --arg otel "${OTEL_ENDPOINT}" \
  --arg secret "oxide/${DEPLOYMENT_ENV_NAME}/l1-rpc-url" \
  --arg state "/oxide/${DEPLOYMENT_ENV_NAME}/runtime/l1-observer/state" \
  --arg version "${TAG}" \
  '{Variables: {
    OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: $manifest,
    OXIDE_L1_OBSERVER_L1_RPC_SECRET_ID: $secret,
    OXIDE_L1_OBSERVER_STATE_PARAMETER: $state,
    OXIDE_L1_OBSERVER_VERSION: $version,
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: $otel
  }}')"
vpc_config="SubnetIds=${SUBNET_IDS},SecurityGroupIds=${SECURITY_GROUP_ID}"

if aws lambda get-function --function-name "${FUNCTION_NAME}" >/dev/null 2>&1; then
  aws lambda wait function-active-v2 --function-name "${FUNCTION_NAME}"
  oxide::with_retry aws lambda update-function-code --function-name "${FUNCTION_NAME}" --image-uri "${IMAGE}" >/dev/null
  aws lambda wait function-updated-v2 --function-name "${FUNCTION_NAME}"
  oxide::with_retry aws lambda update-function-configuration \
    --function-name "${FUNCTION_NAME}" \
    --role "${EXECUTION_ROLE_ARN}" \
    --kms-key-arn "${KMS_KEY_ARN}" \
    --memory-size 256 \
    --timeout 30 \
    --vpc-config "${vpc_config}" \
    --environment "${environment}" >/dev/null
  aws lambda wait function-updated-v2 --function-name "${FUNCTION_NAME}"
else
  oxide::with_retry aws lambda create-function \
    --function-name "${FUNCTION_NAME}" \
    --package-type Image \
    --code "ImageUri=${IMAGE}" \
    --role "${EXECUTION_ROLE_ARN}" \
    --kms-key-arn "${KMS_KEY_ARN}" \
    --memory-size 256 \
    --timeout 30 \
    --vpc-config "${vpc_config}" \
    --environment "${environment}" \
    --description "Publishes Oxide L1 portal escrow metrics." >/dev/null
  aws lambda wait function-active-v2 --function-name "${FUNCTION_NAME}"
fi

aws lambda put-function-concurrency --function-name "${FUNCTION_NAME}" --reserved-concurrent-executions 1 >/dev/null
RULE_NAME="${FUNCTION_NAME}-schedule"
RULE_ARN="$(aws events put-rule --name "${RULE_NAME}" --schedule-expression 'rate(5 minutes)' --state ENABLED --query RuleArn --output text)"
aws events put-targets --rule "${RULE_NAME}" --targets "Id=l1-observer,Arn=$(aws lambda get-function --function-name "${FUNCTION_NAME}" --query 'Configuration.FunctionArn' --output text)" >/dev/null

if ! aws lambda add-permission \
  --function-name "${FUNCTION_NAME}" \
  --statement-id events-invoke \
  --action lambda:InvokeFunction \
  --principal events.amazonaws.com \
  --source-arn "${RULE_ARN}" >/dev/null 2>&1; then
  true
fi
