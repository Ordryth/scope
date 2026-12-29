variable "scale_down_delay_minutes" {
  type    = number
  default = 0
  validation {
    condition     = (var.scale_down_delay_minutes == 0 || var.scale_down_delay_minutes >= 20) && var.scale_down_delay_minutes <= 10080 && floor(var.scale_down_delay_minutes) == var.scale_down_delay_minutes
    error_message = "Use a whole number of idle minutes of 0 or from 20 to 10080."
  }
}

# AWS exposes this Batch setting through UpdateComputeEnvironment. AWS provider
# 6.75 lacks scalingPolicy. Use the official CLI with the same account as Terraform.
resource "terraform_data" "scale_down_delay" {
  triggers_replace = [aws_batch_compute_environment.gpu.arn, var.scale_down_delay_minutes]
  provisioner "local-exec" {
    command = "aws batch update-compute-environment --region ${var.region} --compute-environment ${aws_batch_compute_environment.gpu.arn} --compute-resources scalingPolicy={minScaleDownDelayMinutes=${var.scale_down_delay_minutes}} --no-cli-pager"
  }
}
