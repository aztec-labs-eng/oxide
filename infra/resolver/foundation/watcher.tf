data "aws_subnet" "watcher" {
  id = local.network.service_subnet_ids[var.watcher_az_index]
}
resource "aws_ebs_volume" "watcher_index" {
  availability_zone = data.aws_subnet.watcher.availability_zone
  size              = var.watcher_volume_size_gb
  type              = "gp3"
  encrypted         = true
  lifecycle { prevent_destroy = true }
  tags = { Name = "${local.name}-watcher-index" }
}
