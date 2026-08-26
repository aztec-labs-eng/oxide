#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=util/environment.sh
source "$SCRIPT_DIR/util/environment.sh"
# shellcheck source=util/prerequisite-results.sh
source "$SCRIPT_DIR/util/prerequisite-results.sh"
# shellcheck source=util/dns.sh
source "$SCRIPT_DIR/util/dns.sh"
# shellcheck source=util/certificate.sh
source "$SCRIPT_DIR/util/certificate.sh"

prereq_die() { echo "ERROR: $*" >&2; exit 2; }

oxide::prerequisite_contract() {
  OXIDE_ENV_JSON="$(oxide::environment_json "$ENV_NAME")" || return 2
  OXIDE_ACCOUNT_ID="$(jq -er '.aws.account_id' <<<"$OXIDE_ENV_JSON")"
  OXIDE_REGION="$(jq -er '.aws.region' <<<"$OXIDE_ENV_JSON")"
  OXIDE_REQUIRE_DEFAULT_VPC="$(jq -er '.aws.require_default_vpc' <<<"$OXIDE_ENV_JSON")"
  OXIDE_ORGANIZATION_ID="$(jq -r '.aws.organization_id // ""' <<<"$OXIDE_ENV_JSON")"
  OXIDE_OPERATORS="$(jq -c '.aws.operator_principal_arns' <<<"$OXIDE_ENV_JSON")"
  OXIDE_OIDC_URL="$(oxide::yaml_document_json | jq -er '.github_oidc_defaults.url')"
  OXIDE_OIDC_AUDIENCES="$(oxide::yaml_document_json | jq -c '.github_oidc_defaults.audiences | sort')"
  OXIDE_OIDC_THUMBPRINTS="$(oxide::yaml_document_json | jq -c '.github_oidc_defaults.thumbprints | sort')"
}

oxide::prerequisite_blocked_results() {
  local detail="$1" id
  for id in aws.organization aws.operators aws.caller_operator aws.github_oidc aws.default_vpc state.bucket substrate.remote_builder_ami substrate.tee_host_ami dns.zone dns.delegation certificate.acm; do
    oxide::result "$id" PENDING "$detail"
  done
}

oxide::check_substrate_ami_into_results() {
  local kind="$1" id="$2" publish_command="$3"
  local parameter="/oxide/substrate/${kind}/ami-id" handoff response status ami image_state owner
  handoff="./oxide builder ${publish_command} --env ${ENV_NAME}"
  response="$(aws ssm get-parameter --name "$parameter" --region "$OXIDE_REGION" --output json 2>&1)" || {
    status="$(oxide::aws_failure_status "$response")"
    oxide::result "$id" "$status" "approved ${kind} AMI pointer ${parameter} is absent or inaccessible" "$handoff"
    return
  }
  ami="$(jq -r '.Parameter.Value // ""' <<<"$response")"
  if [[ ! "$ami" =~ ^ami-[0-9a-f]+$ ]]; then
    oxide::result "$id" MISMATCH "${parameter} contains invalid AMI identifier '${ami}'" "$handoff"
    return
  fi
  response="$(aws ec2 describe-images --image-ids "$ami" --owners self --region "$OXIDE_REGION" --output json 2>&1)" || {
    status="$(oxide::aws_failure_status "$response")"
    oxide::result "$id" "$status" "approved ${kind} AMI ${ami} is absent or inaccessible" "$handoff"
    return
  }
  image_state="$(jq -r '.Images[0].State // ""' <<<"$response")"
  owner="$(jq -r '.Images[0].OwnerId // ""' <<<"$response")"
  if [ "$owner" != "$OXIDE_ACCOUNT_ID" ]; then
    oxide::result "$id" MISSING "approved ${kind} AMI ${ami} is not owned by account ${OXIDE_ACCOUNT_ID}" "$handoff"
  elif [ "$image_state" = available ]; then
    oxide::result "$id" OK "${ami} is the available approved ${kind} AMI"
  elif [ "$image_state" = pending ]; then
    oxide::result "$id" PENDING "approved ${kind} AMI ${ami} is still pending" "$handoff"
  else
    oxide::result "$id" MISMATCH "approved ${kind} AMI ${ami} is '${image_state:-missing}', not available" "$handoff"
  fi
}

oxide::check_substrate_amis_into_results() {
  oxide::check_substrate_ami_into_results remote-builder substrate.remote_builder_ami publish-ami
  oxide::check_substrate_ami_into_results tee-host substrate.tee_host_ami publish-tee-host-ami
}

oxide::check_state_into_results() {
  local bucket="oxide-infra-tfstate-${OXIDE_ACCOUNT_ID}" response status
  response="$(aws s3api head-bucket --bucket "$bucket" --region "$OXIDE_REGION" 2>&1)" || {
    status="$(oxide::aws_failure_status "$response")"
    oxide::result state.bucket "$status" "state bucket ${bucket} is absent or inaccessible"
    return
  }
  local public ownership version encryption
  public="$(aws s3api get-public-access-block --bucket "$bucket" --region "$OXIDE_REGION" --output json 2>&1)" || { oxide::result state.bucket "$(oxide::aws_failure_status "$public")" "cannot inspect state bucket public-access block"; return; }
  ownership="$(aws s3api get-bucket-ownership-controls --bucket "$bucket" --region "$OXIDE_REGION" --output json 2>&1)" || { oxide::result state.bucket "$(oxide::aws_failure_status "$ownership")" "cannot inspect state bucket ownership"; return; }
  version="$(aws s3api get-bucket-versioning --bucket "$bucket" --region "$OXIDE_REGION" --output json 2>&1)" || { oxide::result state.bucket "$(oxide::aws_failure_status "$version")" "cannot inspect state bucket versioning"; return; }
  encryption="$(aws s3api get-bucket-encryption --bucket "$bucket" --region "$OXIDE_REGION" --output json 2>&1)" || { oxide::result state.bucket "$(oxide::aws_failure_status "$encryption")" "cannot inspect state bucket encryption"; return; }
  if jq -e '.PublicAccessBlockConfiguration | all(.[]; . == true)' <<<"$public" >/dev/null \
    && jq -e 'any(.OwnershipControls.Rules[]; .ObjectOwnership == "BucketOwnerEnforced")' <<<"$ownership" >/dev/null \
    && [ "$(jq -r '.Status // ""' <<<"$version")" = Enabled ] \
    && jq -e 'any(.ServerSideEncryptionConfiguration.Rules[]; .ApplyServerSideEncryptionByDefault.SSEAlgorithm == "AES256")' <<<"$encryption" >/dev/null; then
    oxide::result state.bucket OK "${bucket} is hardened, encrypted, and versioned"
  else
    oxide::result state.bucket MISMATCH "${bucket} does not match the required hardening contract"
  fi
}

oxide::check_oidc_into_results() {
  local host arn response live_url audiences thumbprints
  host="${OXIDE_OIDC_URL#https://}"; host="${host%/}"
  arn="arn:aws:iam::${OXIDE_ACCOUNT_ID}:oidc-provider/${host}"
  response="$(aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$arn" --output json 2>&1)" || {
    oxide::result aws.github_oidc "$(oxide::aws_failure_status "$response")" "GitHub OIDC provider is absent or inaccessible"
    return
  }
  live_url="$(jq -r '.Url | sub("^https://";"") | rtrimstr("/")' <<<"$response")"
  audiences="$(jq -c '.ClientIDList | sort' <<<"$response")"
  thumbprints="$(jq -c '.ThumbprintList | map(ascii_downcase) | sort' <<<"$response")"
  if [ "$live_url" = "$host" ] && [ "$audiences" = "$OXIDE_OIDC_AUDIENCES" ] && [ "$thumbprints" = "$OXIDE_OIDC_THUMBPRINTS" ]; then
    oxide::result aws.github_oidc OK "$arn"
  else
    oxide::result aws.github_oidc MISMATCH "live OIDC URL, audiences, or thumbprints differ; provision will not overwrite them"
  fi
}

oxide::check_operators_into_results() {
  if [ "$(jq 'length' <<<"$OXIDE_OPERATORS")" -eq 0 ]; then
    oxide::result aws.operators MISMATCH "operator_principal_arns is incomplete"
    return
  fi
  local arn role response failures=() denied=0
  while IFS= read -r arn; do
    role="${arn##*/}"
    response="$(aws iam get-role --role-name "$role" --output json 2>&1)" || {
      if [ "$(oxide::aws_failure_status "$response")" = DENIED ]; then denied=1; else failures+=("$role missing"); fi
      continue
    }
    [ "$(jq -r '.Role.Arn' <<<"$response")" = "$arn" ] || failures+=("$role ARN mismatch")
  done < <(jq -r '.[]' <<<"$OXIDE_OPERATORS")
  if [ "$denied" -eq 1 ]; then oxide::result aws.operators DENIED "cannot validate every declared operator role"
  elif [ "${#failures[@]}" -gt 0 ]; then oxide::result aws.operators MISSING "$(IFS=', '; echo "${failures[*]}")"
  else oxide::result aws.operators OK "$(jq 'length' <<<"$OXIDE_OPERATORS") declared IAM role(s) exist"
  fi
}

oxide::role_identity() {
  local arn="$1"
  case "$arn" in
    arn:aws:sts::*:assumed-role/*/*)
      local account resource="${arn#*:assumed-role/}"
      account="$(cut -d: -f5 <<<"$arn")"
      resource="${resource%/*}"
      printf '%s:%s' "$account" "${resource##*/}"
      ;;
    arn:aws:iam::*:role/*) printf '%s:%s' "$(cut -d: -f5 <<<"$arn")" "${arn##*/}" ;;
    *) printf '%s' "$arn" ;;
  esac
}

oxide::prerequisites_check_into_results() {
  oxide::prerequisite_contract || { oxide::result contract.environment MISMATCH "invalid canonical environment contract"; return; }
  local identity actual_account caller_arn configured_region organization vpcs vpc_count
  identity="$(aws sts get-caller-identity --output json 2>&1)" || {
    oxide::result aws.account "$(oxide::aws_failure_status "$identity")" "cannot call STS GetCallerIdentity"
    oxide::result aws.region PENDING "AWS identity is unavailable"
    oxide::prerequisite_blocked_results "blocked until AWS identity is available"
    return
  }
  actual_account="$(jq -r '.Account' <<<"$identity")"; caller_arn="$(jq -r '.Arn' <<<"$identity")"
  if [ "$actual_account" != "$OXIDE_ACCOUNT_ID" ]; then
    oxide::result aws.account MISMATCH "credentials are for ${actual_account}; contract requires ${OXIDE_ACCOUNT_ID}"
    oxide::result aws.region PENDING "account mismatch blocks regional checks"
    oxide::prerequisite_blocked_results "blocked by AWS account mismatch"
    return
  fi
  oxide::result aws.account OK "$actual_account"

  configured_region="${AWS_REGION:-${AWS_DEFAULT_REGION:-}}"
  [ -n "$configured_region" ] || configured_region="$(aws configure get region 2>/dev/null || true)"
  if [ "$configured_region" = "$OXIDE_REGION" ]; then oxide::result aws.region OK "$configured_region"
  else oxide::result aws.region MISMATCH "configured region '${configured_region:-unset}' must equal ${OXIDE_REGION}"; fi

  if [ -z "$OXIDE_ORGANIZATION_ID" ]; then
    oxide::result aws.organization MISMATCH "organization_id is incomplete in the contract"
  elif organization="$(aws organizations describe-organization --output json 2>&1)"; then
    if [ "$(jq -r '.Organization.Id' <<<"$organization")" = "$OXIDE_ORGANIZATION_ID" ]; then oxide::result aws.organization OK "$OXIDE_ORGANIZATION_ID"
    else oxide::result aws.organization MISMATCH "live organization does not match ${OXIDE_ORGANIZATION_ID}"; fi
  else oxide::result aws.organization "$(oxide::aws_failure_status "$organization")" "cannot validate AWS Organizations membership"; fi

  oxide::check_operators_into_results
  local normalized_caller
  normalized_caller="$(oxide::role_identity "$caller_arn")"
  if jq -e --arg identity "$normalized_caller" 'any(.[]; (split(":")[4] + ":" + split("/")[-1]) == $identity)' <<<"$OXIDE_OPERATORS" >/dev/null; then
    oxide::result aws.caller_operator OK "caller normalizes to a declared operator"
  else
    oxide::result aws.caller_operator OK "informational warning: caller is not a declared operator"
  fi
  oxide::check_oidc_into_results

  if [ "$OXIDE_REQUIRE_DEFAULT_VPC" != true ]; then
    oxide::result aws.default_vpc OK "the contract does not require a default VPC"
  elif vpcs="$(aws ec2 describe-vpcs --region "$OXIDE_REGION" --filters Name=is-default,Values=true --output json 2>&1)"; then
    vpc_count="$(jq '.Vpcs | length' <<<"$vpcs")"
    if [ "$vpc_count" -eq 1 ]; then oxide::result aws.default_vpc OK "$(jq -r '.Vpcs[0].VpcId' <<<"$vpcs")"
    elif [ "$vpc_count" -eq 0 ]; then oxide::result aws.default_vpc MISSING "no default VPC exists in ${OXIDE_REGION}"
    else oxide::result aws.default_vpc MISMATCH "${vpc_count} default VPCs returned; expected exactly one"; fi
  else oxide::result aws.default_vpc "$(oxide::aws_failure_status "$vpcs")" "cannot inspect default VPC"; fi

  oxide::check_state_into_results
  oxide::check_substrate_amis_into_results
  oxide::dns_check_into_results
  oxide::certificate_check_into_results
}

oxide::provision_oidc_if_missing() {
  local host arn response status audiences=() thumbprints=() value
  host="${OXIDE_OIDC_URL#https://}"; host="${host%/}"
  arn="arn:aws:iam::${OXIDE_ACCOUNT_ID}:oidc-provider/${host}"
  if response="$(aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$arn" --output json 2>&1)"; then return 0; fi
  status="$(oxide::aws_failure_status "$response")"; [ "$status" = MISSING ] || return 3
  while IFS= read -r value; do audiences+=("$value"); done < <(jq -r '.[]' <<<"$OXIDE_OIDC_AUDIENCES")
  while IFS= read -r value; do thumbprints+=("$value"); done < <(jq -r '.[]' <<<"$OXIDE_OIDC_THUMBPRINTS")
  aws iam create-open-id-connect-provider --url "$OXIDE_OIDC_URL" \
    --client-id-list "${audiences[@]}" --thumbprint-list "${thumbprints[@]}" \
    --tags Key=project,Value=oxide Key=managed-by,Value=oxide >/dev/null || {
      # Concurrent creation is safe if the exact provider now exists; final check is authoritative.
      aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$arn" >/dev/null 2>&1
    }
}

oxide::prerequisites_provision() {
  local only="$1" identity actual
  oxide::prerequisite_contract || return 2
  identity="$(aws sts get-caller-identity --output json)" || return
  actual="$(jq -r '.Account' <<<"$identity")"
  [ "$actual" = "$OXIDE_ACCOUNT_ID" ] || { echo "ERROR: account mismatch; refusing prerequisite mutation." >&2; return 3; }
  export AWS_REGION="$OXIDE_REGION" AWS_DEFAULT_REGION="$OXIDE_REGION"
  if [ -z "$only" ]; then
    ENV_NAME="$ENV_NAME" "$SCRIPT_DIR/state.sh"
    oxide::provision_oidc_if_missing
    oxide::dns_provision
    oxide::results_begin
    oxide::dns_check_into_results
    local dns_ready
    dns_ready="$(jq -sr 'all(.[] | select(.id == "dns.zone" or .id == "dns.delegation"); .status == "OK")' "$OXIDE_RESULTS_FILE")"
    oxide::results_cleanup
    [ "$dns_ready" = true ] || return 3
    oxide::certificate_provision
    return
  fi
  case "$only" in
    state) ENV_NAME="$ENV_NAME" "$SCRIPT_DIR/state.sh" ;;
    oidc) oxide::provision_oidc_if_missing ;;
    dns) oxide::dns_provision ;;
    certificate) oxide::certificate_provision ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  [ -n "${ENV_NAME:-}" ] || prereq_die "ENV_NAME is not set; use './oxide prerequisites <check|provision> --env <e>'."
  action="${1:-check}"; shift || true
  export OXIDE_JSON_OUTPUT=false
  only=""; json_requested=false
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --json) OXIDE_JSON_OUTPUT=true; json_requested=true ;;
      --only) [ "$#" -ge 2 ] || prereq_die "--only requires state, oidc, dns, or certificate."; only="$2"; shift ;;
      *) prereq_die "unknown option '$1'." ;;
    esac
    shift
  done
  case "$only" in ''|state|oidc|dns|certificate) ;; *) prereq_die "--only must be state, oidc, dns, or certificate." ;; esac
  command -v aws >/dev/null 2>&1 || prereq_die "aws CLI not found on PATH."
  command -v jq >/dev/null 2>&1 || prereq_die "jq not found on PATH."
  # Pin the region from the environment contract, exactly as every deploy entrypoint does — the
  # region check then validates the contract value instead of whatever the operator's profile defaults to.
  region="$(oxide::environment_json "$ENV_NAME" | jq -er '.aws.region')" \
    || prereq_die "invalid environment '${ENV_NAME}' in infra/environments.yaml."
  export AWS_REGION="$region" AWS_DEFAULT_REGION="$region"
  if [ "$action" = provision ]; then
    [ "$json_requested" = false ] || prereq_die "--json is supported only by prerequisites check."
    # 3 = a deliberate gate (delegation pending, cert not issued); anything else is a real failure
    # the trailing check table must not paper over.
    provision_rc=0
    oxide::prerequisites_provision "$only" || provision_rc=$?
    case "$provision_rc" in 0 | 3) ;; *) prereq_die "provision failed (exit ${provision_rc}) before the recheck." ;; esac
  elif [ "$action" = check ]; then
    [ -z "$only" ] || prereq_die "--only is supported only by prerequisites provision."
  else
    prereq_die "action must be check or provision."
  fi
  oxide::results_begin
  trap oxide::results_cleanup EXIT
  oxide::prerequisites_check_into_results
  oxide::results_print
  oxide::results_exit_code
fi
