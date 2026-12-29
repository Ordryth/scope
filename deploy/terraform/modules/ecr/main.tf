variable "name" { type = string }
resource "aws_ecr_repository" "worker" {
  name                 = "${var.name}/worker"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration { scan_on_push = true }
  encryption_configuration { encryption_type = "AES256" }
}
resource "aws_ecr_lifecycle_policy" "worker" {
  repository = aws_ecr_repository.worker.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Retain the ten most recently pushed images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 10 }
      action       = { type = "expire" }
    }]
  })
}
resource "aws_ecr_repository" "models" {
  name                 = "${var.name}/models"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration { scan_on_push = true }
  encryption_configuration { encryption_type = "AES256" }
}

output "models_url" { value = aws_ecr_repository.models.repository_url }
output "models_arn" { value = aws_ecr_repository.models.arn }
output "arn" { value = aws_ecr_repository.worker.arn }
output "url" { value = aws_ecr_repository.worker.repository_url }
