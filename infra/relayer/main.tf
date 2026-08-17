# oxide relayer host
#
# One small egress-only instance per (env, version), running oxide-relayer against that version's
# entry in the env manifest. Applied by `oxide relayer stage`, never by the protocol deploy: the
# relayer is resolver, and a version stands up, proves itself and publishes without one.
#
# Its lifetime is the version's, not the environment's — two versions' relayers run side by side
# through a migration — so the state is keyed per (env, version) rather than sharing the resolver's.
#
# Terraform owns the instance; `deploy/install/relayer-host.sh` stages the image and env onto it
# over SSM once the manifest entry exists.

module "account" {
  source     = "../modules/oxide-account"
  account_id = local.account_id
  env_name   = var.env_name
}

resource "aws_instance" "relayer" {
  # checkov:skip=CKV_AWS_135:EBS optimization is set by the shared relayer launch template the bootstrap owns.
  # checkov:skip=CKV_AWS_126:Detailed monitoring is a launch-template concern; the relayer is watched through its own metrics, not EC2 1-minute stats.

  launch_template {
    id      = data.aws_ssm_parameter.relayer_host_launch_template_id.insecure_value
    version = "$Latest"
  }

  tags = {
    Name         = "oxide-relayer-${var.env_name}-${var.version_name}-host"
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
