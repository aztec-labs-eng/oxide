locals {
  # Reviewed public x86_64 Amazon Linux 2023 host image in eu-west-2.
  relayer_host_ami_id = "ami-0506d85c3cdb18989"
}

data "aws_subnet" "service" {
  id = local.foundation.service_subnet_ids[var.host_az_index]
}

resource "aws_ssm_parameter" "release" {
  name = "/${local.name}/release"
  type = "String"
  value = jsonencode({
    image_uri             = local.image_uri
    catalog_bucket        = var.catalog_bucket
    catalog_prefix        = var.catalog_prefix
    receipts              = var.receipts
    manifest_url          = var.deployment_env_manifest_url
    portal_address        = var.portal_address
    submission_enabled    = var.submission_enabled
    aztec_api_key_enabled = var.aztec_api_key_enabled
    allow_unprofitable    = var.allow_unprofitable
  })
  description = "Nonsecret relayer release settings; never put credentials in this parameter"
}

resource "aws_ebs_volume" "state" {
  availability_zone = data.aws_subnet.service.availability_zone
  size              = var.volume_size_gb
  type              = "gp3"
  encrypted         = true
  lifecycle { prevent_destroy = true }
  tags = { Name = "${local.name}-state" }
}

resource "aws_instance" "relayer" {
  ami                         = local.relayer_host_ami_id
  instance_type               = var.instance_type
  subnet_id                   = data.aws_subnet.service.id
  vpc_security_group_ids      = [local.foundation.relayer_security_group_id]
  iam_instance_profile        = aws_iam_instance_profile.relayer.name
  associate_public_ip_address = false
  user_data_replace_on_change = true
  user_data = templatefile("${path.module}/templates/relayer-user-data.sh.tftpl", {
    volume_id = replace(aws_ebs_volume.state.id, "-", "")
    region    = var.aws_region
    log_group = local.foundation.log_group_name
    bootstrap = jsonencode({ region = var.aws_region, environment = var.environment, release_parameter = aws_ssm_parameter.release.name, aztec_node_url_parameter = var.aztec_node_url_parameter, secret_arns = local.foundation.secret_arns })
    prepare   = file("${path.module}/templates/relayer-prepare.py")
    probe     = file("${path.module}/templates/relayer-probe.py")
  })
  metadata_options { http_tokens = "required" }
  root_block_device {
    encrypted   = true
    volume_type = "gp3"
    volume_size = var.root_volume_size_gb
  }
  tags       = { Name = "${local.name}-host" }
  depends_on = [aws_iam_role_policy.relayer, aws_iam_role_policy_attachment.ssm, terraform_data.input_guardrails, terraform_data.identity]
}

resource "aws_volume_attachment" "state" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.state.id
  instance_id                    = aws_instance.relayer.id
  stop_instance_before_detaching = true
}
