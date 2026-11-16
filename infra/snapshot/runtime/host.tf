locals {
  # Reviewed public x86_64 Amazon Linux 2023 host image for each region, the same as infra/relayer/runtime.
  host_ami_ids = {
    us-east-1 = "ami-04b938437b69a2c9c" # al2023-ami-2023.12.20261026.1-kernel-6.18-x86_64
  }
  host_ami_id = lookup(local.host_ami_ids, var.aws_region, "")
}

data "aws_subnet" "service" {
  id = local.foundation.service_subnet_ids[var.host_az_index]
}

# The host reads this on each service start. Restart the service after a change; see infra/snapshot/README.md.
resource "aws_ssm_parameter" "release" {
  name = "/${local.name}/release"
  type = "String"
  value = jsonencode({
    image_uri      = local.image_uri
    archive_bucket = local.foundation.archive_bucket
    archive_key    = var.archive_key
    archive_sha256 = var.archive_sha256
    pinned_block   = var.pinned_block
    public_url     = "https://${local.public_domain}"
  })
  description = "Nonsecret snapshot release settings; never put credentials in this parameter"
}

resource "aws_ebs_volume" "state" {
  availability_zone = data.aws_subnet.service.availability_zone
  size              = var.volume_size_gb
  type              = "gp3"
  encrypted         = true
  lifecycle { prevent_destroy = true }
  tags = { Name = "${local.name}-state" }
}

resource "aws_instance" "snapshot" {
  ami                         = local.host_ami_id
  instance_type               = var.instance_type
  subnet_id                   = data.aws_subnet.service.id
  vpc_security_group_ids      = [local.foundation.host_security_group_id]
  iam_instance_profile        = aws_iam_instance_profile.snapshot.name
  associate_public_ip_address = false
  user_data_replace_on_change = true
  user_data = templatefile("${path.module}/templates/snapshot-user-data.sh.tftpl", {
    volume_id = replace(aws_ebs_volume.state.id, "-", "")
    region    = var.aws_region
    log_group = local.foundation.log_group_name
    bootstrap = jsonencode({ region = var.aws_region, environment = var.environment, rollup_version = var.rollup_version, release_parameter = aws_ssm_parameter.release.name })
    prepare   = file("${path.module}/templates/snapshot-prepare.sh")
    probe     = file("${path.module}/templates/snapshot-probe.mjs")
  })
  metadata_options { http_tokens = "required" }
  root_block_device {
    encrypted   = true
    volume_type = "gp3"
    volume_size = var.root_volume_size_gb
  }
  tags       = { Name = "${local.name}-host" }
  depends_on = [aws_iam_role_policy.snapshot, aws_iam_role_policy_attachment.ssm, terraform_data.input_guardrails]
}

resource "aws_volume_attachment" "state" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.state.id
  instance_id                    = aws_instance.snapshot.id
  stop_instance_before_detaching = true
}
