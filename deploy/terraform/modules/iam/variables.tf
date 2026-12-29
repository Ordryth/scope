variable "name" { type = string }
variable "repository_arn" { type = string }
variable "models_repository_arn" { type = string }
variable "outputs_arn" { type = string }
variable "model_arns" { type = list(string) }
variable "log_group_arn" { type = string }
variable "secret_arns" { type = list(string) }
