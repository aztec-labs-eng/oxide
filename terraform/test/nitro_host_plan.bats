#!/usr/bin/env bats
#
# Plan-time assertions for terraform/modules/nitro-host. Verifies the
# resource set matches what the legacy enclave/aws/stack.yaml CFN template
# provisions, plus the three deliberate improvements (secure-role-wrapped
# IAM role, explicit egress rule, forced root-volume encryption).

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  FIXTURE_OK="$REPO/terraform/test/fixtures/nitro_host_ok"
  PLANFILE="$(mktemp -t oxide-nitro-host-plan.XXXXXX.bin)"
  PLANJSON="$(mktemp -t oxide-nitro-host-plan.XXXXXX.json)"
}

teardown() {
  rm -f "$PLANFILE" "$PLANJSON"
}

plan() {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"
}

@test "plan declares the expected resource set" {
  plan
  required=(
    "module.nitro_host.aws_security_group.this"
    "module.nitro_host.aws_vpc_security_group_ingress_rule.ssh"
    "module.nitro_host.aws_vpc_security_group_ingress_rule.proxy"
    "module.nitro_host.aws_vpc_security_group_egress_rule.all"
    "module.nitro_host.aws_instance.this"
    "module.nitro_host.aws_iam_instance_profile.this"
    "module.nitro_host.aws_eip.this[0]"
    "module.nitro_host.module.role.aws_iam_role.this"
  )
  for addr in "${required[@]}"; do
    found=$(jq -r --arg a "$addr" '[ .resource_changes[]? | select(.address == $a) ] | length' "$PLANJSON")
    if [ "$found" -eq 0 ]; then
      echo "Missing planned resource: $addr" >&2
      return 1
    fi
  done
}

@test "instance has Nitro Enclaves enabled" {
  plan
  jq -e '
    .resource_changes[]
    | select(.address == "module.nitro_host.aws_instance.this")
    | .change.after.enclave_options[0].enabled == true
  ' "$PLANJSON"
}

@test "root volume is gp3 + encrypted" {
  plan
  jq -e '
    .resource_changes[]
    | select(.address == "module.nitro_host.aws_instance.this")
    | .change.after.root_block_device[0]
    | .volume_type == "gp3" and .encrypted == true and .delete_on_termination == true
  ' "$PLANJSON"
}

@test "instance enforces IMDSv2 with tokens required" {
  plan
  jq -e '
    .resource_changes[]
    | select(.address == "module.nitro_host.aws_instance.this")
    | .change.after.metadata_options[0]
    | .http_endpoint == "enabled" and .http_tokens == "required"
  ' "$PLANJSON"
}

@test "security group has SSH + proxy ingress on the expected ports" {
  plan
  ssh_port=$(jq -r '.resource_changes[] | select(.address == "module.nitro_host.aws_vpc_security_group_ingress_rule.ssh") | .change.after.from_port' "$PLANJSON")
  [ "$ssh_port" = "22" ]
  proxy_port=$(jq -r '.resource_changes[] | select(.address == "module.nitro_host.aws_vpc_security_group_ingress_rule.proxy") | .change.after.from_port' "$PLANJSON")
  [ "$proxy_port" = "8080" ]
}

@test "egress rule is explicit (-1 protocol, 0.0.0.0/0)" {
  plan
  jq -e '
    .resource_changes[]
    | select(.address == "module.nitro_host.aws_vpc_security_group_egress_rule.all")
    | .change.after
    | .ip_protocol == "-1" and .cidr_ipv4 == "0.0.0.0/0"
  ' "$PLANJSON"
}

@test "IAM role attaches AmazonSSMManagedInstanceCore" {
  plan
  jq -e '
    [
      .resource_changes[]
      | select(.type == "aws_iam_role_policy_attachment")
      | .change.after.policy_arn
    ]
    | any(. == "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore")
  ' "$PLANJSON"
}

@test "IAM role attaches AmazonEC2ContainerRegistryReadOnly" {
  # The host pulls the oxide-tee image from ECR during register-enclave; without
  # this attachment the docker pull 401s and the deploy fails after-the-fact
  # rather than at plan time.
  plan
  jq -e '
    [
      .resource_changes[]
      | select(.type == "aws_iam_role_policy_attachment")
      | .change.after.policy_arn
    ]
    | any(. == "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly")
  ' "$PLANJSON"
}

@test "IAM role name follows the oxide-<name>-host convention" {
  plan
  name=$(jq -r '.resource_changes[] | select(.address == "module.nitro_host.module.role.aws_iam_role.this") | .change.after.name' "$PLANJSON")
  [ "$name" = "oxide-fixture-ok-host" ]
}

@test "user_data references the right Node version + allocator config" {
  plan
  jq -r '.resource_changes[] | select(.address == "module.nitro_host.aws_instance.this") | .change.after.user_data' "$PLANJSON" \
    | base64 -d > "$BATS_TEST_TMPDIR/userdata.sh" \
    || jq -r '.resource_changes[] | select(.address == "module.nitro_host.aws_instance.this") | .change.after.user_data' "$PLANJSON" > "$BATS_TEST_TMPDIR/userdata.sh"
  grep -q "setup_24.x" "$BATS_TEST_TMPDIR/userdata.sh"
  grep -q "cpu_count: 2" "$BATS_TEST_TMPDIR/userdata.sh"
  grep -q "memory_mib: 4096" "$BATS_TEST_TMPDIR/userdata.sh"
}

@test "invalid name rejected at validate time" {
  cd "$REPO/terraform/test/fixtures/nitro_host_bad_name"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"lowercase"* ]]
}

@test "non-Nitro instance type rejected at validate time" {
  cd "$REPO/terraform/test/fixtures/nitro_host_bad_instance_type"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"c5.xlarge"* ]]
}
