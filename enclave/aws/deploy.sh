#!/usr/bin/env bash
# Manually deploy the oxide-tee enclave to the terraform-provisioned dev Nitro
# host, using the same ECR + SSM path as cd-dev's register-enclave job. This is
# the local mirror of that flow — build the enclave + proxy images, push them to
# ECR, then SSM the host to build the EIF and bring the services up — so a green
# run here is real evidence the cd-dev path will work before you cut a release.
#
# Prereqs:
#   - aws CLI v2 authenticated to the oxide-dev account (default profile: oxide)
#   - docker running locally
#   - bridge context exported so enclave/build.sh can bake it into PCR0:
#       set -a; source yarn-project/scripts/.env; set +a
#     (provides PORTAL_ADDRESS, L1_CHAIN_ID, L2_TOKEN_ADDRESS, ROLLUP_VERSION)
#
# Usage:
#   ./enclave/aws/deploy.sh
#   AWS_PROFILE=other ./enclave/aws/deploy.sh
#   NITRO_HOST_NAME_TAG=oxide-tee-dev-host ./enclave/aws/deploy.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=enclave/aws/lib.sh
source "${SCRIPT_DIR}/lib.sh"

export AWS_PROFILE="${AWS_PROFILE:-oxide}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-us-east-1}"
NAME_TAG="${NITRO_HOST_NAME_TAG:-oxide-tee-dev-host}"
PROXY_HTTP_PORT="${TEE_PROXY_PORT:-8080}"

# Bridge context — enclave/build.sh enforces these too, but fail early + loud.
: "${PORTAL_ADDRESS:?bridge context missing: source yarn-project/scripts/.env first}"
: "${L1_CHAIN_ID:?L1_CHAIN_ID required}"
: "${L2_TOKEN_ADDRESS:?L2_TOKEN_ADDRESS required}"
: "${ROLLUP_VERSION:?ROLLUP_VERSION required}"

account_id="$(aws sts get-caller-identity --query Account --output text)"
registry="${account_id}.dkr.ecr.${AWS_DEFAULT_REGION}.amazonaws.com"
tag="manual-$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
image_uri="${registry}/oxide-tee:${tag}"
proxy_uri="${registry}/oxide-tee-proxy:${tag}"

echo "── 1/5  Build enclave image (bridge context → PCR0) ──"
"${REPO_ROOT}/enclave/build.sh"

echo "── 2/5  Build proxy image ──"
docker build -f "${REPO_ROOT}/yarn-project/tee-proxy/Dockerfile" \
  -t oxide-tee-proxy:latest "${REPO_ROOT}"

echo "── 3/5  Push both images to ECR (${tag}) ──"
aws ecr get-login-password | docker login --username AWS --password-stdin "$registry"
docker tag oxide-tee-enclave:latest "$image_uri"
docker push "$image_uri"
docker tag oxide-tee-proxy:latest "$proxy_uri"
docker push "$proxy_uri"

echo "── 4/5  Stage on the Nitro host via SSM ──"
instance_id="$(oxide::discover_instance_id "$NAME_TAG")"
public_ip="$(oxide::discover_public_ip "$instance_id")"
echo "  instance=${instance_id} ip=${public_ip}"
host_out="$(oxide::ssm_run_host_stage "$instance_id" "$image_uri" "$proxy_uri" "manual deploy ${tag}")"
echo "$host_out"
payload="$(oxide::parse_host_deploy "$host_out")"
pcr0="$(printf '%s' "$payload" | jq -r .pcr0)"
eif_sha="$(printf '%s' "$payload" | jq -r .eifSha256)"

echo "── 5/5  External /health check ──"
health="http://${public_ip}:${PROXY_HTTP_PORT}/health"
ok=
for _ in $(seq 1 60); do
  if curl -sf "$health" | grep -q OK; then ok=1; break; fi
  sleep 5
done
test -n "$ok" || { echo "/health on ${health} never returned OK" >&2; exit 1; }

cat <<DONE

Enclave deployed.
  image:      ${image_uri}
  proxy:      ${proxy_uri}
  PCR0:       ${pcr0}
  EIF sha256: ${eif_sha}
  proxy URL:  http://${public_ip}:${PROXY_HTTP_PORT}/rpc

Next: register the enclave on the portal:
  cd yarn-project && \\
  TEE_ENCLAVE_HTTP_URL=http://${public_ip}:${PROXY_HTTP_PORT}/rpc \\
  yarn workspace @oxide/scripts deploy:register-enclave --env dev --portal "${PORTAL_ADDRESS}"
DONE
