output "pipeline_arn" {
  description = "Manual Image Builder pipeline used by the substrate publisher."
  value       = aws_imagebuilder_image_pipeline.builder.arn
}

