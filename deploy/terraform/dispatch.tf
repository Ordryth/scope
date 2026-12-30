# One Standard execution name per SCOPE job closes the ambiguous SubmitJob retry window.
resource "aws_iam_role" "dispatch" {
  name = "${local.name}-${var.region}-dispatch"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "states.amazonaws.com" },
    Condition = { StringEquals = { "aws:SourceAccount" = local.account } } }]
  })
}
resource "aws_iam_role_policy" "dispatch" {
  role = aws_iam_role.dispatch.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["batch:SubmitJob", "batch:TagResource"], Resource = concat([module.batch.queue_arn, module.batch.spot_queue_arn, module.batch.job_definition_arn], flatten([for runner in module.additional_gpu : [runner.queue_arn, runner.spot_queue_arn, runner.job_definition_arn]])) }]
  })
}
resource "aws_sfn_state_machine" "dispatch" {
  name     = "${local.name}-dispatch"
  role_arn = aws_iam_role.dispatch.arn
  definition = jsonencode({
    QueryLanguage = "JSONata"
    StartAt       = "Submit"
    States = { Submit = { Type = "Task", Resource = "arn:${data.aws_partition.current.partition}:states:::aws-sdk:batch:submitJob",
    Arguments = "{% $states.input %}", End = true } }
  })
  depends_on = [aws_iam_role_policy.dispatch]
}
resource "aws_iam_role_policy" "monitor_jobs" {
  role = module.iam.api_role_name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "states:StartExecution", Resource = aws_sfn_state_machine.dispatch.arn },
      { Effect = "Allow", Action = "states:DescribeExecution", Resource = "${replace(aws_sfn_state_machine.dispatch.arn, ":stateMachine:", ":execution:")}:*" },
      { Effect = "Allow", Action = ["batch:DescribeJobs", "batch:DescribeJobQueues", "batch:DescribeComputeEnvironments", "ecs:ListContainerInstances", "ecs:DescribeContainerInstances", "ecs:DescribeTasks", "servicequotas:GetServiceQuota", "pricing:GetProducts", "ec2:DescribeSpotPriceHistory", "ec2:DescribeInstanceTypeOfferings", "ec2:DescribeInstanceTypes"], Resource = "*" },
      { Effect = "Allow", Action = ["batch:TerminateJob", "batch:CancelJob"], Resource = "arn:${data.aws_partition.current.partition}:batch:${var.region}:${local.account}:job/*",
      Condition = { StringEquals = { "aws:ResourceTag/ScopeQueue" = concat([module.batch.queue_arn, module.batch.spot_queue_arn], flatten([for runner in module.additional_gpu : [runner.queue_arn, runner.spot_queue_arn]])) } } },
      { Effect = "Allow", Action = ["logs:GetLogEvents"], Resource = "${aws_cloudwatch_log_group.worker.arn}:*" }
    ]
  })
}
locals {
  hardware = {
    "g4dn.12xlarge" = { gpu = "t4", cards = 4, vram = 16 }
    "g4dn.xlarge"   = { gpu = "t4", cards = 1, vram = 16 }
    "g6e.xlarge"    = { gpu = "l40s", cards = 1, vram = 48 }
    "p3.2xlarge"    = { gpu = "v100-16gb", cards = 1, vram = 16 }
    "p3dn.24xlarge" = { gpu = "v100-32gb", cards = 8, vram = 32 }
    "g7.2xlarge"    = { gpu = "rtx-pro-4500", cards = 1, vram = 32 }
    "g7e.2xlarge"   = { gpu = "rtx-pro-6000", cards = 1, vram = 96 }
    "g5.12xlarge"   = { gpu = "a10g", cards = 4, vram = 24 }
    "g5.xlarge"     = { gpu = "a10g", cards = 1, vram = 24 }
    "g6.xlarge"     = { gpu = "l4", cards = 1, vram = 24 }
    "p5.48xlarge"   = { gpu = "h100", cards = 8, vram = 80 }
    "p5e.48xlarge"  = { gpu = "h200", cards = 8, vram = 141 }
    "p5en.48xlarge" = { gpu = "h200", cards = 8, vram = 141 }
    "p4d.24xlarge"  = { gpu = "a100-40gb", cards = 8, vram = 40 }
    "p4de.24xlarge" = { gpu = "a100-80gb", cards = 8, vram = 80 }
  }
}
data "aws_pricing_product" "instance" {
  service_code = "AmazonEC2"
  dynamic "filters" {
    for_each = { instanceType = var.instance_types[0], regionCode = var.region, operatingSystem = "Linux", tenancy = "Shared", preInstalledSw = "NA", capacitystatus = "Used", operation = "RunInstances" }
    content {
      field = filters.key
      value = filters.value
    }
  }
}
data "aws_pricing_product" "extra" {
  for_each     = var.additional_gpu_pools
  service_code = "AmazonEC2"
  dynamic "filters" {
    for_each = { instanceType = each.key, regionCode = var.region, operatingSystem = "Linux", tenancy = "Shared", preInstalledSw = "NA", capacitystatus = "Used", operation = "RunInstances" }
    content {
      field = filters.key
      value = filters.value
    }
  }
}
locals {
  price_terms = one(values(jsondecode(data.aws_pricing_product.instance.result).terms.OnDemand))
  hourly_usd  = tonumber(one(values(local.price_terms.priceDimensions)).pricePerUnit.USD)
}
locals {
  executor_config = {
    region           = var.region
    bucket           = module.storage.outputs_name
    registry         = split("/", module.ecr.url)[0]
    repository       = module.ecr.models_url
    logGroup         = aws_cloudwatch_log_group.worker.name
    callbackQueue    = aws_sqs_queue.completions.url
    callbackEndpoint = "${aws_apigatewayv2_api.callback.api_endpoint}/v1/batch-completions"
    # hourlyMicros is the on-demand baseline per GPU. Connected Spot runs look up the current EC2 rate.
    pools = concat([for spot in [false, true] : merge(local.hardware[var.instance_types[0]], {
      spot         = spot
      instanceType = var.instance_types[0]
      queue        = spot ? module.batch.spot_queue_arn : module.batch.queue_arn, definition = module.batch.job_definition_arn,
      dispatch     = aws_sfn_state_machine.dispatch.arn,
      hourlyMicros = floor(0.5 + local.hourly_usd * 1000000 / local.hardware[var.instance_types[0]].cards)
      })], flatten([for instance, runner in module.additional_gpu : [
      for spot in [false, true] : merge(local.hardware[instance], {
        spot         = spot, instanceType = instance
        queue        = spot ? runner.spot_queue_arn : runner.queue_arn
        definition   = runner.job_definition_arn, dispatch = aws_sfn_state_machine.dispatch.arn
        hourlyMicros = floor(0.5 + tonumber(one(values(one(values(jsondecode(data.aws_pricing_product.extra[instance].result).terms.OnDemand)).priceDimensions)).pricePerUnit.USD) * 1000000 / local.hardware[instance].cards)
      })
    ]]))
  }
}

output "aws_executor" { value = local.executor_config }
