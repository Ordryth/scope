data "aws_caller_identity" "current" {}
locals {
  task_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id } }
    }]
  })
  pull = [
    { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = "*" },
    { Effect = "Allow", Action = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"], Resource = var.repository_arn }
  ]
  logs = { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${var.log_group_arn}:*" }
  storage = concat([
    { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload"], Resource = ["${var.outputs_arn}/*"] },
    { Effect = "Allow", Action = ["s3:ListBucket", "s3:GetBucketLocation"], Resource = concat([var.outputs_arn], var.model_arns) }
  ], [for arn in var.model_arns : { Effect = "Allow", Action = ["s3:GetObject"], Resource = ["${arn}/*"] }])
}
resource "aws_iam_role" "instance" {
  name = "${var.name}-instance"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}
resource "aws_iam_instance_profile" "batch" {
  name = var.name
  role = aws_iam_role.instance.name
}
resource "aws_iam_role_policy" "agent" {
  name = "ecs-agent"
  role = aws_iam_role.instance.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.pull, [local.logs, {
      Effect   = "Allow"
      Action   = ["ecs:CreateCluster", "ecs:DeregisterContainerInstance", "ecs:DiscoverPollEndpoint", "ecs:Poll", "ecs:RegisterContainerInstance", "ecs:StartTelemetrySession", "ecs:Submit*", "ecs:UpdateContainerInstancesState"]
      Resource = "*"
      }, {
      Effect   = "Allow"
      Action   = ["s3:GetBucketLocation"]
      Resource = [var.outputs_arn]
      }], [for arn in var.model_arns : {
      Effect   = "Allow"
      Action   = ["s3:GetObject"]
      Resource = ["${arn}/*"]
    }])
  })
}
resource "aws_iam_role" "task" {
  for_each           = toset(["api", "execution", "job"])
  name               = "${var.name}-${each.key}"
  assume_role_policy = local.task_trust
}
resource "aws_iam_role_policy" "execution" {
  name   = "pull-and-log"
  role   = aws_iam_role.task["execution"].id
  policy = jsonencode({ Version = "2012-10-17", Statement = concat(local.pull, [local.logs]) })
}
resource "aws_iam_role_policy" "job_pull" {
  role = aws_iam_role.task["job"].id
  policy = jsonencode({ Version = "2012-10-17", Statement = concat(local.pull, [{
    Effect   = "Allow"
    Action   = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"]
    Resource = var.models_repository_arn
  }]) })
}
resource "aws_iam_policy" "storage" {
  name   = "${var.name}-storage"
  policy = jsonencode({ Version = "2012-10-17", Statement = concat(local.storage, [{ Effect = "Allow", Action = "s3:DeleteObject", Resource = "${var.outputs_arn}/checkpoints/*" }]) })
}
resource "aws_iam_role_policy_attachment" "storage" {
  for_each   = toset(["api", "job"])
  role       = aws_iam_role.task[each.key].name
  policy_arn = aws_iam_policy.storage.arn
}
resource "aws_iam_role_policy" "secrets" {
  name = "read-scope-config"
  role = aws_iam_role.task["api"].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = var.secret_arns }]
  })
}
