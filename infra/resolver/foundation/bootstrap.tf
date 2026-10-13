data "aws_ssm_parameter" "al2023_ami" {
  count = var.bootstrap_enabled ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}
data "aws_iam_policy_document" "bootstrap_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}
resource "aws_iam_role" "bootstrap" {
  count              = var.bootstrap_enabled ? 1 : 0
  name               = "${local.short}-bootstrap"
  assume_role_policy = data.aws_iam_policy_document.bootstrap_assume.json
}
resource "aws_iam_role_policy_attachment" "bootstrap_ssm" {
  count      = var.bootstrap_enabled ? 1 : 0
  role       = aws_iam_role.bootstrap[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}
resource "aws_iam_role_policy" "bootstrap_secrets" {
  count = var.bootstrap_enabled ? 1 : 0
  name  = "${local.name}-bootstrap-secrets"
  role  = aws_iam_role.bootstrap[0].id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [aws_db_instance.resolver.master_user_secret[0].secret_arn, aws_secretsmanager_secret.resolver["db-app"].arn] },
    { Effect = "Allow", Action = ["kms:Decrypt"], Resource = [aws_kms_key.secrets.arn] }
  ] })
}
resource "aws_iam_instance_profile" "bootstrap" {
  count = var.bootstrap_enabled ? 1 : 0
  name  = "${local.name}-bootstrap"
  role  = aws_iam_role.bootstrap[0].name
}
resource "aws_instance" "bootstrap" {
  count                       = var.bootstrap_enabled ? 1 : 0
  ami                         = data.aws_ssm_parameter.al2023_ami[0].value
  instance_type               = var.bootstrap_instance_type
  subnet_id                   = local.network.service_subnet_ids[0]
  vpc_security_group_ids      = [aws_security_group.bootstrap.id]
  iam_instance_profile        = aws_iam_instance_profile.bootstrap[0].name
  associate_public_ip_address = false
  metadata_options { http_tokens = "required" }
  root_block_device { encrypted = true }
  tags = { Name = "${local.name}-bootstrap" }
}
