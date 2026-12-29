output "vpc_id" { value = aws_vpc.scope.id }
output "public_subnet_ids" { value = aws_subnet.public[*].id }
output "private_subnet_ids" { value = aws_subnet.private[*].id }
output "worker_sg" { value = aws_security_group.client["worker"].id }
output "api_sg" { value = aws_security_group.client["api"].id }
