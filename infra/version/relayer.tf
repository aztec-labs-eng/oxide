# The version's relayer host. One small egress-only instance per version, so relayers for two
# versions run side by side through a migration; destroying this root terminates it and its SQLite
# state with it, which is the same contract the version teardown already had.
#
# The host carries no version config at launch: 06-relayer stages the image and env onto it over SSM
# once the manifest entry exists. Terraform owns the instance, the deploy owns what runs on it.

resource "aws_instance" "relayer" {
  # checkov:skip=CKV_AWS_135:EBS optimization is set by the shared relayer launch template the bootstrap owns.
  # checkov:skip=CKV_AWS_126:Detailed monitoring is a launch-template concern; the relayer is watched through its own metrics, not EC2 1-minute stats.
  count = var.enable_relayer_host ? 1 : 0

  launch_template {
    id      = data.aws_ssm_parameter.relayer_host_launch_template_id[0].insecure_value
    version = "$Latest"
  }

  tags = {
    Name         = "oxide-relayer-${var.deployment_env_name}-${var.version_name}-host"
    "oxide:tier" = "relayer-host"
  }

  # A bootstrap re-apply that bumps the shared launch template (a new AMI, a resized root volume) must
  # not silently replace a running relayer — replacement drops its SQLite state and its in-flight
  # leases. Rebuilding is a deliberate `terraform apply -replace`, not a side effect of an unrelated
  # apply in another root.
  lifecycle {
    ignore_changes = [launch_template]
  }
}
