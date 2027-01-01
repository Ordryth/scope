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
variable "alert_email" {
  description = "Address that receives outage notifications after confirming the SNS subscription."
  type        = string
  default     = null
}
resource "aws_sns_topic_subscription" "outage_email" {
  count     = var.alert_email == null ? 0 : 1
  topic_arn = var.alerts_topic
  protocol  = "email"
  endpoint  = var.alert_email
}
variable "dashboard_alias" {
  type    = object({ name = string, certificate_arn = string })
  default = null
}
variable "dashboard_domain" {
  description = "Custom dashboard hostname and its issued regional ACM certificate. Set primary after the DNS CNAME resolves to API Gateway."
  type        = object({ name = string, certificate_arn = string, primary = optional(bool, false) })
  default     = null
}
variable "desktop" {
  description = "Optional browser desktop delivery. Supply published template digests, the TURN URI and the ARN of its plaintext REST-auth secret."
  type        = object({ images = map(string), turn_url = string, turn_secret_arn = string })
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
variable "chatgpt_callback_url" {
  type    = string
  default = null
}

variable "browser_mcp" {
  type    = bool
  default = false
}

module "hosted" {
  browser_mcp          = var.browser_mcp
  chatgpt_callback_url = var.chatgpt_callback_url
  source               = "../terraform/modules/hosted"
  name                 = "scope-hosted"
  vpc                  = var.vpc
  subnets              = var.private_subnets
  api_sg               = aws_security_group.hosted.id
  region               = var.region
  images               = var.images
  alerts               = var.alerts_topic
  dashboard_domain     = var.dashboard_domain
  dashboard_alias      = var.dashboard_alias
  gcp_billing_secret   = var.gcp_billing_secret
  desktop              = var.desktop
}
output "dashboard_url" { value = module.hosted.url }
output "dashboard_dns_target" { value = module.hosted.dashboard_dns_target }
output "dashboard_alias_dns_target" { value = module.hosted.dashboard_alias_dns_target }
output "hosted_api_role" { value = module.hosted.principal }
