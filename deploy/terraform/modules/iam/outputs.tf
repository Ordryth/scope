output "job_role_name" { value = aws_iam_role.task["job"].name }
output "instance_profile" { value = aws_iam_instance_profile.batch.arn }
output "job_role" { value = aws_iam_role.task["job"].arn }
output "execution_role" { value = aws_iam_role.task["execution"].arn }
output "api_role_name" { value = aws_iam_role.task["api"].name }
output "api_role_arn" { value = aws_iam_role.task["api"].arn }
