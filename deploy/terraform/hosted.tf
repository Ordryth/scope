variable "customer_trust" {
  description = "Optional hosted principal, workspace external ID and approved model image digests for a customer-owned runner stack."
  type        = object({ principal = string, external_id = string, trusted_images = list(string), first_job_image = optional(string), desktop_images = optional(map(string), {}) })
  default     = null
  validation {
    condition = var.customer_trust == null ? true : (var.customer_trust.first_job_image == null ? true : (
      can(regex("^[^ @]+@sha256:[0-9a-f]{64}$", var.customer_trust.first_job_image)) &&
      contains(var.customer_trust.trusted_images, var.customer_trust.first_job_image)
    ))
    error_message = "first_job_image must be an immutable smoke image listed in trusted_images."
  }
}
resource "aws_ssm_parameter" "runner" {
  count = var.customer_trust == null ? 0 : 1
  name  = "/scope/runner/config"
  type  = "String"
  tier  = "Intelligent-Tiering"
  value = jsonencode(merge(local.executor_config, { desktop = { images = var.customer_trust.desktop_images, diskGb = 100 }, spotCheckpointRecovery = true, trustedImages = var.customer_trust.trusted_images, firstJobImage = var.customer_trust.first_job_image }))
}
resource "aws_iam_role" "customer" {
  count = var.customer_trust == null ? 0 : 1
  name  = "${local.name}-runner"
  path  = "/scope-customer/"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = "sts:AssumeRole",
  Principal = { AWS = var.customer_trust.principal }, Condition = { StringEquals = { "sts:ExternalId" = var.customer_trust.external_id } } }] })
}
resource "aws_iam_role_policy" "customer" {
  count = var.customer_trust == null ? 0 : 1
  role  = aws_iam_role.customer[0].id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = "ssm:GetParameter", Resource = aws_ssm_parameter.runner[0].arn },
    { Effect = "Allow", Action = "states:StartExecution", Resource = aws_sfn_state_machine.dispatch.arn },
    { Effect = "Allow", Action = "states:DescribeExecution", Resource = "${replace(aws_sfn_state_machine.dispatch.arn, ":stateMachine:", ":execution:")}:job-*" },
    { Effect = "Allow", Action = ["servicequotas:GetServiceQuota", "ec2:DescribeInstanceTypes", "ec2:DescribeSpotPriceHistory", "ecs:DescribeTasks", "batch:DescribeJobs"], Resource = "*" },
    { Effect = "Allow", Action = "batch:TerminateJob", Resource = "arn:aws:batch:${var.region}:${local.account}:job/*", Condition = { StringEquals = { "aws:ResourceTag/ScopeQueue" = [for p in local.executor_config.pools : p.queue] } } },
    { Effect = "Allow", Action = "logs:GetLogEvents", Resource = "${aws_cloudwatch_log_group.worker.arn}:*" },
    { Effect = "Allow", Action = "s3:ListBucket", Resource = "arn:aws:s3:::${module.storage.outputs_name}",
    Condition = { StringLike = { "s3:prefix" = "checkpoints/${trimprefix(var.customer_trust.external_id, "scope-")}/*" } } },
    { Effect = "Allow", Action = "s3:DeleteObject", Resource = "arn:aws:s3:::${module.storage.outputs_name}/checkpoints/${trimprefix(var.customer_trust.external_id, "scope-")}/*" },
    { Effect = "Allow", Action = "s3:GetObject", Resource = "arn:aws:s3:::${module.storage.outputs_name}/*" }
  ] })
}
output "customer_runner_role" { value = try(aws_iam_role.customer[0].arn, null) }
