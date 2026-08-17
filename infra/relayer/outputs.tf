output "relayer_instance_id" {
  description = "The host `deploy/install/relayer-host.sh` stages oxide-relayer onto over SSM."
  value       = aws_instance.relayer.id
}
