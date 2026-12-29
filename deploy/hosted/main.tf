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
  source  = "../terraform/modules/hosted"
  name    = "scope-hosted"
  vpc     = var.vpc
  subnets = var.private_subnets
  api_sg  = aws_security_group.hosted.id
  region  = var.region
  images  = var.images
  alerts  = var.alerts_topic
}
output "dashboard_url" { value = module.hosted.url }
output "hosted_api_role" { value = module.hosted.principal }
