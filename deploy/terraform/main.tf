data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_availability_zones" "regional" {
  state = "available"
  filter {
    name   = "zone-type"
    values = ["availability-zone"]
  }
}
data "aws_ec2_instance_type_offerings" "gpu" {
  location_type = "availability-zone"
  filter {
    name   = "instance-type"
    values = var.instance_types
  }
}
locals {
  name           = "scope-${var.environment}"
  account        = data.aws_caller_identity.current.account_id
  eligible_zones = sort(tolist(setintersection(data.aws_availability_zones.regional.names, data.aws_ec2_instance_type_offerings.gpu.locations)))
  zones          = length(var.availability_zones) == 0 ? slice(local.eligible_zones, 0, min(2, length(local.eligible_zones))) : var.availability_zones
}
resource "terraform_data" "environment" {
  input = var.environment
  lifecycle {
    precondition {
      condition     = length(local.zones) == 2 && length(setsubtract(local.zones, local.eligible_zones)) == 0
      error_message = "Choose a region and instance types with GPU offerings in two standard AZs. Any explicit AZs must also offer a configured GPU type."
    }
    precondition {
      condition     = terraform.workspace == var.environment || terraform.workspace == "default" && var.environment == "dev"
      error_message = "Use the matching environment workspace. The default workspace is reserved for dev."
    }
  }
}
module "networking" {
  source     = "./modules/networking"
  name       = local.name
  cidr       = var.vpc_cidr
  zones      = local.zones
  nat_per_az = var.nat_per_az
}
module "storage" {
  source             = "./modules/storage"
  prefix             = "${local.name}-${local.account}-${var.region}"
  enable_model_cache = var.enable_model_cache
}
module "ecr" {
  source = "./modules/ecr"
  name   = local.name
}
module "iam" {
  source                = "./modules/iam"
  name                  = "${local.name}-${var.region}"
  repository_arn        = module.ecr.arn
  models_repository_arn = module.ecr.models_arn
  outputs_arn           = module.storage.outputs_arn
  model_arns            = module.storage.model_arns
  log_group_arn         = aws_cloudwatch_log_group.worker.arn
  secret_arns           = [aws_secretsmanager_secret.api.arn, local.database_secret_arn]
}
module "batch" {
  source                   = "./modules/batch"
  name                     = local.name
  region                   = var.region
  subnets                  = module.networking.private_subnet_ids
  worker_sg                = module.networking.worker_sg
  instance_profile         = module.iam.instance_profile
  job_role                 = module.iam.job_role
  execution_role           = module.iam.execution_role
  image                    = "${module.ecr.url}:${var.worker_image_tag}"
  output_bucket            = module.storage.outputs_name
  model_bucket             = module.storage.model_name
  log_group                = aws_cloudwatch_log_group.worker.name
  scale_down_delay_minutes = var.environment == "prod" ? 20 : 0
  instance_types           = var.instance_types
  max_vcpus                = var.max_vcpus
  depends_on               = [module.iam]
}
module "additional_gpu" {
  for_each                 = var.additional_gpu_pools
  source                   = "./modules/batch"
  name                     = "${local.name}-${replace(each.key, ".", "-")}"
  region                   = var.region
  subnets                  = module.networking.private_subnet_ids
  worker_sg                = module.networking.worker_sg
  instance_profile         = module.iam.instance_profile
  job_role                 = module.iam.job_role
  execution_role           = module.iam.execution_role
  image                    = "${module.ecr.url}:${coalesce(var.additional_gpu_worker_tag, var.worker_image_tag)}"
  output_bucket            = module.storage.outputs_name
  model_bucket             = module.storage.model_name
  log_group                = aws_cloudwatch_log_group.worker.name
  scale_down_delay_minutes = var.environment == "prod" ? 20 : 0
  instance_types           = [each.key]
  max_vcpus                = each.value
  depends_on               = [module.iam]
}
resource "aws_iam_role_policy" "submit" {
  name = "submit-scope-jobs"
  role = module.iam.api_role_name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "batch:SubmitJob"
      Resource = [module.batch.queue_arn, module.batch.job_definition_arn]
    }]
  })
}
