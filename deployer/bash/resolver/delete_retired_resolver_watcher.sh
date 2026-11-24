#!/usr/bin/env bash
# Deletes the AWS objects of the retired SIPA watcher that the resolver foundation forgot (see
# infra/resolver/foundation/retired_watcher.tf). Run it by hand for one operator after the runtime apply terminated the
# watcher. Without --delete it only checks and prints what it would delete. It keeps the watcher log group.
#
# It refuses to delete anything unless every check passes:
#   - Neither Terraform state manages a watcher object any more.
#   - No watcher instance exists, other than terminated ones.
#   - The volume is detached.
#   - No network interface uses the security group, and only the known proxy rule refers to it.
#   - No instance uses the instance profile, and it holds only the watcher role.
#   - The role has no inline policy, only the SSM managed policy and no other instance profile.
set -euo pipefail

usage() {
  echo 'usage: delete_retired_resolver_watcher ENVIRONMENT OPERATOR_ID [--delete]' >&2
  exit 2
}
[[ $# -eq 2 || ($# -eq 3 && $3 == --delete) ]] || usage
export TARGET_ENVIRONMENT=$1 OPERATOR_ID=$2
delete=false
[[ ${3:-} == --delete ]] && delete=true
: "${RESOLVER_STATE_BUCKET:?RESOLVER_STATE_BUCKET is required}"
: "${AWS_REGION:?AWS_REGION is required}"

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
source "$root/deployer/bash/lib/resolver_common.sh"
resolver_load_namespace

# The names of infra/resolver/foundation/versions.tf.
name="oxide-resolver-$TARGET_ENVIRONMENT-$OPERATOR_ID"
if ((${#name} <= 24)); then
  short=$name
else
  short="${name:0:17}-$(printf '%s' "$name" | sha1sum | cut -c1-6)"
fi
ssm_policy='arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore'

aws_json() { aws "$@" --output json --no-cli-pager; }
fail() {
  echo "refusing: $*" >&2
  exit 1
}
# Prints the IAM read, or nothing when the entity does not exist. Any other error stops the script.
iam_read() {
  local out err
  err=$(mktemp)
  if out=$(aws_json iam "$@" 2>"$err"); then
    rm -f -- "$err"
    printf '%s' "$out"
  elif grep -q NoSuchEntity "$err"; then
    rm -f -- "$err"
  else
    cat "$err" >&2
    rm -f -- "$err"
    fail "aws iam $1 failed"
  fi
}

# 1. Neither Terraform state manages a watcher object.
for key in "$resolver_foundation_state_key" "$resolver_runtime_state_key"; do
  state=$(aws s3 cp "s3://$RESOLVER_STATE_BUCKET/$key" - --no-cli-pager) || fail "cannot read state $key"
  managed=$(jq -r '
    [.resources[] | select(.mode == "managed") | . as $r | .instances[]
      | select(($r.name | test("watcher")) or (.index_key? == "watcher"))
      | "\($r.type).\($r.name)" + (if .index_key? then "[\(.index_key | tojson)]" else "" end)] | .[]' <<<"$state")
  [[ -z $managed ]] || fail "state $key still manages: $(tr '\n' ' ' <<<"$managed"); run the deploy first"
done
echo 'Neither Terraform state manages a watcher object.'

# 2. No watcher instance is left.
instances=$(aws_json ec2 describe-instances --filters "Name=tag:Name,Values=$name-watcher" \
  'Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped' \
  --query 'Reservations[].Instances[].InstanceId')
[[ $(jq length <<<"$instances") -eq 0 ]] || fail "watcher instances still exist: $(jq -c . <<<"$instances")"
echo 'No watcher instance is left.'

# 3. The volume is detached.
volumes=$(aws_json ec2 describe-volumes --filters "Name=tag:Name,Values=$name-watcher-index" --query 'Volumes')
(($(jq length <<<"$volumes") <= 1)) || fail "more than one volume is named $name-watcher-index"
volume=$(jq -r '.[0].VolumeId // empty' <<<"$volumes")
if [[ -n $volume ]]; then
  jq -e '.[0].State == "available" and (.[0].Attachments | length) == 0' <<<"$volumes" >/dev/null ||
    fail "volume $volume is attached or not available"
  echo "Volume $volume is detached."
fi

# 4. Nothing uses the security group, and only the proxy's database rule refers to it.
groups=$(aws_json ec2 describe-security-groups --filters "Name=group-name,Values=$name-watcher" --query 'SecurityGroups')
(($(jq length <<<"$groups") <= 1)) || fail "more than one security group is named $name-watcher"
group=$(jq -r '.[0].GroupId // empty' <<<"$groups")
proxy_rules=()
if [[ -n $group ]]; then
  vpc=$(jq -r '.[0].VpcId' <<<"$groups")
  interfaces=$(aws_json ec2 describe-network-interfaces --filters "Name=group-id,Values=$group" \
    --query 'NetworkInterfaces[].NetworkInterfaceId')
  [[ $(jq length <<<"$interfaces") -eq 0 ]] || fail "security group $group is in use by $(jq -c . <<<"$interfaces")"
  proxy=$(aws_json ec2 describe-security-groups \
    --filters "Name=group-name,Values=$name-proxy" "Name=vpc-id,Values=$vpc" --query 'SecurityGroups[0].GroupId' |
    jq -r '. // empty')
  [[ -n $proxy ]] || fail "no security group $name-proxy in $vpc"
  vpc_groups=$(aws_json ec2 describe-security-groups --filters "Name=vpc-id,Values=$vpc" --query 'SecurityGroups[].GroupId')
  rules=$(aws_json ec2 describe-security-group-rules \
    --filters "Name=group-id,Values=$(jq -r 'join(",")' <<<"$vpc_groups")" --query 'SecurityGroupRules')
  # Rules of other groups that refer to the watcher group. Its own rules go with it.
  referring=$(jq -c --arg group "$group" \
    '[.[] | select(.GroupId != $group and .ReferencedGroupInfo.GroupId? == $group)]' <<<"$rules")
  unexpected=$(jq -c --arg proxy "$proxy" '[.[] | select(
      (.GroupId == $proxy and (.IsEgress | not) and .IpProtocol == "tcp" and .FromPort == 5432 and .ToPort == 5432)
      | not) | .SecurityGroupRuleId]' <<<"$referring")
  [[ $unexpected == '[]' ]] || fail "other rules refer to security group $group: $unexpected"
  mapfile -t proxy_rules < <(jq -r '.[].SecurityGroupRuleId' <<<"$referring")
  echo "Security group $group is unused; proxy rules that refer to it: ${proxy_rules[*]:-none}."
fi

# 5. No instance uses the instance profile, and it holds only the watcher role.
profile_json=$(iam_read get-instance-profile --instance-profile-name "$name-watcher")
profile_roles=()
if [[ -n $profile_json ]]; then
  profile_arn=$(jq -r '.InstanceProfile.Arn' <<<"$profile_json")
  users=$(aws_json ec2 describe-instances --filters "Name=iam-instance-profile.arn,Values=$profile_arn" \
    'Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped' \
    --query 'Reservations[].Instances[].InstanceId')
  [[ $(jq length <<<"$users") -eq 0 ]] || fail "instance profile $name-watcher is in use by $(jq -c . <<<"$users")"
  mapfile -t profile_roles < <(jq -r '.InstanceProfile.Roles[].RoleName' <<<"$profile_json")
  for role in "${profile_roles[@]}"; do
    [[ $role == "$short-watcher" ]] || fail "instance profile $name-watcher holds the unexpected role $role"
  done
  echo "Instance profile $name-watcher is unused."
fi

# 6. The role has no inline policy, only the SSM managed policy, and no other instance profile.
role_exists=false
role_json=$(iam_read get-role --role-name "$short-watcher")
if [[ -n $role_json ]]; then
  role_exists=true
  inline=$(aws_json iam list-role-policies --role-name "$short-watcher" --query 'PolicyNames')
  [[ $(jq length <<<"$inline") -eq 0 ]] || fail "role $short-watcher still has inline policies $(jq -c . <<<"$inline")"
  attached=$(aws_json iam list-attached-role-policies --role-name "$short-watcher" --query 'AttachedPolicies[].PolicyArn')
  jq -e --arg ssm "$ssm_policy" 'all(. == $ssm)' <<<"$attached" >/dev/null ||
    fail "role $short-watcher has unexpected managed policies $(jq -c . <<<"$attached")"
  others=$(aws_json iam list-instance-profiles-for-role --role-name "$short-watcher" \
    --query 'InstanceProfiles[].InstanceProfileName')
  jq -e --arg profile "$name-watcher" 'all(. == $profile)' <<<"$others" >/dev/null ||
    fail "role $short-watcher is in other instance profiles $(jq -c . <<<"$others")"
  last_used=$(jq -r '.Role.RoleLastUsed.LastUsedDate // "never"' <<<"$role_json")
  echo "Role $short-watcher has only the SSM policy; last used: $last_used."
fi

if [[ -z $volume && -z $group && -z $profile_json && $role_exists == false ]]; then
  echo 'Nothing to delete.'
  exit 0
fi
if [[ $delete != true ]]; then
  echo 'Every check passed. Run again with --delete to delete:'
  [[ -z $volume ]] || echo "  volume $volume"
  for rule in "${proxy_rules[@]}"; do echo "  proxy rule $rule"; done
  [[ -z $group ]] || echo "  security group $group"
  [[ -z $profile_json ]] || echo "  instance profile $name-watcher"
  [[ $role_exists == false ]] || echo "  role $short-watcher"
  exit 0
fi

if [[ -n $volume ]]; then
  aws ec2 delete-volume --volume-id "$volume"
  echo "Deleted volume $volume."
fi
if [[ -n $group ]]; then
  if ((${#proxy_rules[@]} > 0)); then
    aws ec2 revoke-security-group-ingress --group-id "$proxy" --security-group-rule-ids "${proxy_rules[@]}" >/dev/null
    echo "Revoked proxy rules ${proxy_rules[*]}."
  fi
  aws ec2 delete-security-group --group-id "$group" >/dev/null
  echo "Deleted security group $group."
fi
if [[ -n $profile_json ]]; then
  for role in "${profile_roles[@]}"; do
    aws iam remove-role-from-instance-profile --instance-profile-name "$name-watcher" --role-name "$role"
  done
  aws iam delete-instance-profile --instance-profile-name "$name-watcher"
  echo "Deleted instance profile $name-watcher."
fi
if [[ $role_exists == true ]]; then
  if [[ $(jq length <<<"$attached") -gt 0 ]]; then
    aws iam detach-role-policy --role-name "$short-watcher" --policy-arn "$ssm_policy"
  fi
  aws iam delete-role --role-name "$short-watcher"
  echo "Deleted role $short-watcher."
fi
echo "Kept log group /oxide/resolver/$TARGET_ENVIRONMENT/$OPERATOR_ID/watcher."
