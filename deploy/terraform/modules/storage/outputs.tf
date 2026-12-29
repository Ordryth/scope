output "outputs_name" { value = aws_s3_bucket.scope["outputs"].id }
output "outputs_arn" { value = aws_s3_bucket.scope["outputs"].arn }
output "model_name" { value = try(aws_s3_bucket.scope["models"].id, null) }
output "model_arns" { value = var.enable_model_cache ? [aws_s3_bucket.scope["models"].arn] : [] }
