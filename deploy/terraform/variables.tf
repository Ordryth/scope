variable "region" {
  type    = string
  default = "us-east-1"
}
variable "environment" {
  type    = string
  default = "dev"
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "Choose dev or prod."
  }
}
variable "vpc_cidr" {
  type    = string
  default = "10.42.0.0/16"
}
variable "availability_zones" {
  type    = list(string)
  default = []
  validation {
    condition     = length(var.availability_zones) == 0 || length(distinct(var.availability_zones)) == 2 && length(var.availability_zones) == 2
    error_message = "Supply two distinct regional AZ names or use automatic selection."
  }
}
variable "nat_per_az" {
  type    = bool
  default = false
}
variable "enable_model_cache" {
  type    = bool
  default = true
}
variable "instance_types" {
  type    = list(string)
  default = ["g5.xlarge"]
  validation {
    condition     = length(var.instance_types) == 1 && contains(["g4dn.xlarge", "g4dn.12xlarge", "g5.xlarge", "g5.12xlarge", "g6.xlarge", "g6e.xlarge", "p3.2xlarge", "p3dn.24xlarge", "g7.2xlarge", "g7e.2xlarge", "p4d.24xlarge", "p4de.24xlarge", "p5.48xlarge", "p5e.48xlarge", "p5en.48xlarge"], var.instance_types[0])
    error_message = "Each queue must have a single known instance type for GPU placement and metering."
  }
}
variable "max_vcpus" {
  type    = number
  default = 20
}
variable "enable_rds" {
  type    = bool
  default = false
}
variable "db_instance_class" {
  type    = string
  default = "db.t3.micro"
}
variable "worker_image_tag" {
  type    = string
  default = "phase8-spot-v1"
}
variable "monthly_budget_usd" {
  type    = number
  default = 100
}
variable "alert_email" {
  type     = string
  default  = null
  nullable = true
}

variable "additional_gpu_pools" {
  description = "Extra dedicated GPU pools, keyed by EC2 instance type with a per-environment vCPU ceiling."
  type        = map(number)
  default     = {}
  validation {
    condition = alltrue([for instance, cap in var.additional_gpu_pools :
      contains(keys(local.hardware), instance) && !contains(var.instance_types, instance) && cap >= 4 && floor(cap) == cap
    ])
    error_message = "Choose distinct supported GPU instances and integer vCPU limits of at least four."
  }
}
variable "additional_gpu_worker_tag" {
  type        = string
  default     = null
  description = "Optional published worker version for additional GPU pools."
}
