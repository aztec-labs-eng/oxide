output "function_arn" {
  description = "Forwarder function. Subscription filters send log batches to it."
  value       = aws_lambda_function.forwarder.arn
  depends_on  = [aws_lambda_permission.logs]
}
