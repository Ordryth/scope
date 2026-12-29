locals {
  buckets = var.enable_model_cache ? toset(["outputs", "models"]) : toset(["outputs"])
}
resource "aws_s3_bucket" "scope" {
  for_each = local.buckets
  bucket   = "${var.prefix}-${each.key}"
}
resource "aws_s3_bucket_public_access_block" "scope" {
  for_each                = aws_s3_bucket.scope
  bucket                  = each.value.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
resource "aws_s3_bucket_versioning" "scope" {
  for_each = aws_s3_bucket.scope
  bucket   = each.value.id
  versioning_configuration { status = "Enabled" }
}
resource "aws_s3_bucket_server_side_encryption_configuration" "scope" {
  for_each = aws_s3_bucket.scope
  bucket   = each.value.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}
resource "aws_s3_bucket_policy" "tls" {
  for_each = aws_s3_bucket.scope
  bucket   = each.value.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [each.value.arn, "${each.value.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.scope]
}
resource "aws_s3_bucket_lifecycle_configuration" "outputs" {
  bucket     = aws_s3_bucket.scope["outputs"].id
  depends_on = [aws_s3_bucket_versioning.scope]
  rule {
    id     = "expire-outputs"
    status = "Enabled"
    filter {}
    expiration { days = 30 }
    noncurrent_version_expiration { noncurrent_days = 1 }
    abort_incomplete_multipart_upload { days_after_initiation = 7 }
  }
  rule {
    id     = "clear-orphan-markers"
    status = "Enabled"
    filter {}
    expiration { expired_object_delete_marker = true }
  }
}
