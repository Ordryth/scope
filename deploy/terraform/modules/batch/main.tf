resource "aws_launch_template" "worker" {
  name_prefix = "${var.name}-"
  user_data   = filebase64("${path.module}/launcher.mime")
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      encrypted             = true
      volume_type           = "gp3"
      volume_size           = 100
      delete_on_termination = true
    }
  }
}
# Batch creates or reuses AWSServiceRoleForBatch when service_role is omitted.
resource "aws_batch_compute_environment" "gpu" {
  name_prefix = "${var.name}-gpu-"
  type        = "MANAGED"
  compute_resources {
    type                = "EC2"
    allocation_strategy = "BEST_FIT_PROGRESSIVE"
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
    tags = { Name = "${var.name}-gpu", Project = "scope" }
  }
  lifecycle { create_before_destroy = true }
}
resource "aws_batch_scheduling_policy" "priority" {
  name = var.name
  fair_share_policy {
    compute_reservation = 0
    share_decay_seconds = 60
  }
}
resource "aws_batch_job_queue" "gpu" {
  name                  = "${var.name}-gpu"
  state                 = "ENABLED"
  priority              = 1
  scheduling_policy_arn = aws_batch_scheduling_policy.priority.arn
  compute_environment_order {
    order               = 1
    compute_environment = aws_batch_compute_environment.gpu.arn
  }
}
resource "aws_batch_job_definition" "worker" {
  name                  = "${var.name}-worker"
  type                  = "container"
  platform_capabilities = ["EC2"]
  retry_strategy { attempts = 3 }
  timeout { attempt_duration_seconds = 3600 }
  container_properties = jsonencode({
    image            = var.image
    jobRoleArn       = var.job_role
    executionRoleArn = var.execution_role
    privileged       = false
    volumes          = [{ name = "docker-api", host = { sourcePath = "/var/run/docker.sock" } }, { name = "spot-notice", host = { sourcePath = "/run/scope-notices" } }]
    mountPoints      = [{ sourceVolume = "docker-api", containerPath = "/var/run/docker.sock", readOnly = true }, { sourceVolume = "spot-notice", containerPath = "/run/scope-notices", readOnly = true }]
    resourceRequirements = [
      { type = "GPU", value = "1" },
      { type = "VCPU", value = "4" },
      { type = "MEMORY", value = "8192" }
    ]
    environment = concat([{ name = "SCOPE_OUTPUT_BUCKET", value = var.output_bucket }],
    var.model_bucket == null ? [] : [{ name = "SCOPE_MODEL_BUCKET", value = var.model_bucket }])
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = var.log_group
        awslogs-region        = var.region
        awslogs-stream-prefix = "job"
      }
    }
  })
}
