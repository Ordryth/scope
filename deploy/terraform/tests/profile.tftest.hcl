mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_pricing_product" {
    defaults = { result = "{\"terms\":{\"OnDemand\":{\"term\":{\"priceDimensions\":{\"hour\":{\"pricePerUnit\":{\"USD\":\"1.006\"}}}}}}}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b", "us-east-1c"] }
  }
  mock_data "aws_ec2_instance_type_offerings" {
    defaults = { locations = ["us-east-1b", "us-east-1c"] }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
}

run "profile" {
  command = plan

  assert {
    condition     = local.zones == tolist(["us-east-1b", "us-east-1c"]) && length(output.public_subnet_ids) == 2 && length(output.private_subnet_ids) == 2
    error_message = "Public and private subnet pairs must use the two GPU-capable zones."
  }
  assert {
    condition     = length(aws_db_instance.scope) == (var.enable_rds ? 1 : 0) && length(aws_secretsmanager_secret.external_db) == (var.enable_rds ? 0 : 1)
    error_message = "The environment must have exactly one source of database credentials."
  }
  assert {
    condition     = alltrue([for db in aws_db_instance.scope : db.storage_encrypted && !db.publicly_accessible && db.manage_master_user_password && db.multi_az == (var.environment == "prod")])
    error_message = "Managed databases must be private and encrypted, with production Multi-AZ enabled."
  }
  assert {
    condition     = tonumber(aws_budgets_budget.monthly.limit_amount) == var.monthly_budget_usd && aws_cloudwatch_metric_alarm.failed.threshold == 1
    error_message = "Cost and failed-job thresholds must match the selected profile."
  }
}
