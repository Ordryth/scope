resource "aws_db_subnet_group" "web" {
  name       = local.name
  subnet_ids = var.subnets
}
resource "aws_security_group" "db" {
  name_prefix = "scope-hosted-db-"
  vpc_id      = var.vpc
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [var.api_sg]
  }
}
resource "aws_db_instance" "web" {
  identifier                  = local.name
  engine                      = "postgres"
  engine_version              = "15"
  instance_class              = "db.t4g.micro"
  username                    = "scope_admin"
  db_name                     = "scope_workspace"
  manage_master_user_password = true
  allocated_storage           = 20
  max_allocated_storage       = 100
  storage_type                = "gp3"
  storage_encrypted           = true
  publicly_accessible         = false
  db_subnet_group_name        = aws_db_subnet_group.web.name
  vpc_security_group_ids      = [aws_security_group.db.id]
  backup_retention_period     = 7
  copy_tags_to_snapshot       = true
  deletion_protection         = true
  skip_final_snapshot         = false
  final_snapshot_identifier   = "${local.name}-final"
}
