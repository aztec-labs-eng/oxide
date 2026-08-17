output "host_ami_id" {
  description = "Baked TEE host AMI id."
  value       = one(aws_imagebuilder_image.host.output_resources[0].amis[*].image)
}
