resource "aws_secretsmanager_secret" "api" {
  name_prefix = "${local.name}/api-"
  description = "SCOPE API keys and sensitive runtime configuration"
}
resource "aws_secretsmanager_secret" "external_db" {
  count       = var.enable_rds ? 0 : 1
  name_prefix = "${local.name}/database-"
  description = "Connection credentials for the external SCOPE PostgreSQL database"
}
resource "aws_db_subnet_group" "scope" {
  count      = var.enable_rds ? 1 : 0
  name       = local.name
  subnet_ids = module.networking.private_subnet_ids
}
resource "aws_security_group" "postgres" {
  count       = var.enable_rds ? 1 : 0
  name_prefix = "${local.name}-postgres-"
  vpc_id      = module.networking.vpc_id
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [module.networking.api_sg]
  }
}
resource "aws_db_instance" "scope" {
  count                       = var.enable_rds ? 1 : 0
  identifier                  = local.name
  engine                      = "postgres"
  engine_version              = "15"
  instance_class              = var.db_instance_class
  allocated_storage           = 20
  max_allocated_storage       = 100
  storage_type                = "gp3"
  storage_encrypted           = true
  db_name                     = "scope"
  username                    = "scope_admin"
  manage_master_user_password = true
  db_subnet_group_name        = aws_db_subnet_group.scope[0].name
  vpc_security_group_ids      = [aws_security_group.postgres[0].id]
  publicly_accessible         = false
  multi_az                    = var.environment == "prod"
  backup_retention_period     = var.environment == "prod" ? 14 : 1
  deletion_protection         = var.environment == "prod"
  skip_final_snapshot         = var.environment != "prod"
  final_snapshot_identifier   = var.environment == "prod" ? "${local.name}-final" : null
  copy_tags_to_snapshot       = true
}
locals {
  database_secret_arn = var.enable_rds ? aws_db_instance.scope[0].master_user_secret[0].secret_arn : aws_secretsmanager_secret.external_db[0].arn
}
