resource "aws_cloudwatch_log_group" "worker" {
  name              = "/scope/${var.environment}/worker"
  retention_in_days = var.environment == "prod" ? 90 : 14
}
resource "aws_sns_topic" "alerts" {
  name = "${local.name}-alerts"
}
resource "aws_sns_topic_subscription" "email" {
  count     = var.alert_email == null ? 0 : 1
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}
locals {
  budget_name = "${local.name}-${var.region}-monthly"
  budget_arn  = "arn:${data.aws_partition.current.partition}:budgets::${local.account}:budget/${local.budget_name}"
}
data "aws_iam_policy_document" "alerts" {
  statement {
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts.arn]
    principals {
      type        = "Service"
      identifiers = ["budgets.amazonaws.com", "cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account]
    }
    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [local.budget_arn, "arn:${data.aws_partition.current.partition}:cloudwatch:${var.region}:${local.account}:alarm:${local.name}-failed-jobs"]
    }
  }
}
resource "aws_sns_topic_policy" "alerts" {
  arn    = aws_sns_topic.alerts.arn
  policy = data.aws_iam_policy_document.alerts.json
}
resource "aws_budgets_budget" "monthly" {
  name         = local.budget_name
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"
  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = [aws_sns_topic.alerts.arn]
  }
  depends_on = [aws_sns_topic_policy.alerts]
}
resource "aws_cloudwatch_log_group" "failures" {
  name              = "/aws/events/${local.name}-failed"
  retention_in_days = 14
}
resource "aws_cloudwatch_event_rule" "failed" {
  name = "${local.name}-failed"
  event_pattern = jsonencode({
    source        = ["aws.batch"]
    "detail-type" = ["Batch Job State Change"]
    detail        = { status = ["FAILED"], jobQueue = [module.batch.queue_arn] }
  })
}
resource "aws_cloudwatch_log_resource_policy" "events" {
  policy_name = "${local.name}-batch-events"
  policy_document = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = ["events.amazonaws.com", "delivery.logs.amazonaws.com"] }
      Action    = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource  = "${aws_cloudwatch_log_group.failures.arn}:*"
    }]
  })
}
resource "aws_cloudwatch_event_target" "failed" {
  rule       = aws_cloudwatch_event_rule.failed.name
  arn        = aws_cloudwatch_log_group.failures.arn
  depends_on = [aws_cloudwatch_log_resource_policy.events]
}
resource "aws_cloudwatch_log_metric_filter" "failed" {
  name           = "FailedJobs"
  log_group_name = aws_cloudwatch_log_group.failures.name
  pattern        = ""
  metric_transformation {
    name      = "FailedJobs"
    namespace = "SCOPE/${var.environment}"
    value     = "1"
  }
}
resource "aws_cloudwatch_metric_alarm" "failed" {
  alarm_name          = "${local.name}-failed-jobs"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  period              = 60
  statistic           = "Sum"
  metric_name         = aws_cloudwatch_log_metric_filter.failed.metric_transformation[0].name
  namespace           = "SCOPE/${var.environment}"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
