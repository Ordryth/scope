resource "aws_batch_compute_environment" "spot" {
  name_prefix = "${var.name}-spot-"
  type        = "MANAGED"
  compute_resources {
    type                = "SPOT"
    allocation_strategy = "SPOT_PRICE_CAPACITY_OPTIMIZED"
    min_vcpus           = 0
    max_vcpus           = var.max_vcpus
    instance_type       = var.instance_types
    instance_role       = var.instance_profile
    subnets             = var.subnets
    security_group_ids  = [var.worker_sg]
    ec2_configuration { image_type = "ECS_AL2023_NVIDIA" }
    launch_template {
      launch_template_id = aws_launch_template.worker.id
      version            = tostring(aws_launch_template.worker.latest_version)
    }
    tags = { Project = "scope", Name = "${var.name}-spot" }
  }
  lifecycle { create_before_destroy = true }
}
resource "aws_batch_job_queue" "spot" {
  name                  = "${var.name}-spot"
  state                 = "ENABLED"
  priority              = 1
  scheduling_policy_arn = aws_batch_scheduling_policy.priority.arn
  compute_environment_order {
    order               = 1
    compute_environment = aws_batch_compute_environment.spot.arn
  }
}
output "spot_queue_arn" { value = aws_batch_job_queue.spot.arn }
