terraform {
  required_version = ">= 1.11, < 2"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
  backend "s3" {}
}
variable "region" { type = string }
variable "vpc" { type = string }
variable "private_subnets" { type = list(string) }
variable "images" {
  type = object({ api = string, dashboard = string })
  validation {
    condition     = alltrue([for image in values(var.images) : can(regex("@sha256:[a-f0-9]{64}$", image))])
    error_message = "Pin both ECR images by digest."
  }
}
variable "alerts_topic" { type = string }
variable "dashboard_domain" {
  description = "Custom dashboard hostname and its issued regional ACM certificate. Set primary after the DNS CNAME resolves to API Gateway."
  type        = object({ name = string, certificate_arn = string, primary = optional(bool, false) })
  default     = null
}
variable "gcp_billing_secret" {
  description = "Secrets Manager reference for optional Google Cloud pricing. Use json_key for key/value secrets and kms_key_arn for a customer-managed encryption key."
  type        = object({ arn = string, json_key = optional(string), kms_key_arn = optional(string) })
  default     = null
}
provider "aws" {
  region = var.region
  default_tags { tags = { Project = "scope", Component = "hosted-control-plane" } }
}
resource "aws_security_group" "hosted" {
  name_prefix = "scope-hosted-tasks-"
  vpc_id      = var.vpc
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
module "hosted" {
  source             = "../terraform/modules/hosted"
  name               = "scope-hosted"
  vpc                = var.vpc
  subnets            = var.private_subnets
  api_sg             = aws_security_group.hosted.id
  region             = var.region
  images             = var.images
  alerts             = var.alerts_topic
  dashboard_domain   = var.dashboard_domain
  gcp_billing_secret = var.gcp_billing_secret
}
output "dashboard_url" { value = module.hosted.url }
output "dashboard_dns_target" { value = module.hosted.dashboard_dns_target }
output "hosted_api_role" { value = module.hosted.principal }
