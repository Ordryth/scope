variable "desktop" {
  description = "Optional browser desktop delivery. Supply published template digests, the TURN URI and the ARN of its plaintext REST-auth secret."
  type        = object({ images = map(string), turn_url = string, turn_secret_arn = string })
  default     = null
}
variable "name" { type = string }
variable "region" { type = string }
variable "vpc" { type = string }
variable "subnets" { type = list(string) }
variable "api_sg" { type = string }
variable "alerts" { type = string }
variable "images" { type = object({ api = string, dashboard = string }) }
variable "gcp_billing_secret" {
  type    = object({ arn = string, json_key = optional(string), kms_key_arn = optional(string) })
  default = null
}
locals {
  name       = "${var.name}-web"
  task_trust = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole" }] })
  request_limits = {
    "ANY /v1/auth/login"                           = { rate = 10, burst = 25 }
    "ANY /v1/auth/callback"                        = { rate = 10, burst = 25 }
    "ANY /v1/runner/source.tar.gz"                 = { rate = 3, burst = 10 }
    "ANY /v1/cloud-connections/{id}/runner-config" = { rate = 5, burst = 15 }
  }
}
resource "aws_apigatewayv2_api" "web" {
  name          = local.name
  protocol_type = "HTTP"
}
resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.web.id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit = 100
    throttling_rate_limit  = 50
  }
  dynamic "route_settings" {
    for_each = local.request_limits
    content {
      route_key              = aws_apigatewayv2_route.limited[route_settings.key].route_key
      throttling_burst_limit = route_settings.value.burst
      throttling_rate_limit  = route_settings.value.rate
    }
  }
}
resource "aws_security_group" "edge" {
  name_prefix = "scope-edge-"
  vpc_id      = var.vpc
  egress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
resource "aws_security_group" "alb" {
  name_prefix = "scope-web-lb-"
  vpc_id      = var.vpc
  ingress {
    from_port       = 80
    to_port         = 80
    protocol        = "tcp"
    security_groups = [aws_security_group.edge.id]
  }
  egress {
    from_port       = 3000
    to_port         = 3001
    protocol        = "tcp"
    security_groups = [var.api_sg]
  }
}
resource "aws_vpc_security_group_ingress_rule" "web" {
  security_group_id            = var.api_sg
  referenced_security_group_id = aws_security_group.alb.id
  ip_protocol                  = "tcp"
  from_port                    = 3000
  to_port                      = 3001
}
resource "aws_lb" "web" {
  name               = local.name
  internal           = true
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = var.subnets
}
resource "aws_lb_target_group" "web" {
  name                 = local.name
  port                 = 3000
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = var.vpc
  deregistration_delay = 15
  health_check {
    path              = "/ready"
    port              = "3001"
    interval          = 15
    healthy_threshold = 2
  }
}
resource "aws_lb_listener" "web" {
  load_balancer_arn = aws_lb.web.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web.arn
  }
}
resource "aws_apigatewayv2_vpc_link" "web" {
  name               = local.name
  security_group_ids = [aws_security_group.edge.id]
  subnet_ids         = var.subnets
}
resource "aws_apigatewayv2_integration" "web" {
  api_id                 = aws_apigatewayv2_api.web.id
  integration_type       = "HTTP_PROXY"
  integration_method     = "ANY"
  connection_type        = "VPC_LINK"
  connection_id          = aws_apigatewayv2_vpc_link.web.id
  integration_uri        = aws_lb_listener.web.arn
  payload_format_version = "1.0"
  request_parameters = merge(
    { "overwrite:path" = "$request.path", "overwrite:header.x-scope-client-ip" = "$context.identity.sourceIp" },
    local.custom_primary ? { "overwrite:header.x-scope-entry-domain" = "$context.domainName" } : {}
  )
}
resource "aws_apigatewayv2_route" "web" {
  api_id    = aws_apigatewayv2_api.web.id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.web.id}"
}
resource "aws_apigatewayv2_route" "limited" {
  for_each  = local.request_limits
  api_id    = aws_apigatewayv2_api.web.id
  route_key = each.key
  target    = "integrations/${aws_apigatewayv2_integration.web.id}"
}
resource "aws_cognito_user_pool" "users" {
  name                     = local.name
  auto_verified_attributes = ["email"]
  username_attributes      = ["email"]
  username_configuration { case_sensitive = false }
  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }
}
resource "aws_cognito_user_pool_domain" "web" {
  domain       = "scope-${aws_apigatewayv2_api.web.id}"
  user_pool_id = aws_cognito_user_pool.users.id
}
resource "aws_cognito_user_pool_client" "web" {
  name                                 = local.name
  user_pool_id                         = aws_cognito_user_pool.users.id
  generate_secret                      = false
  supported_identity_providers         = ["COGNITO"]
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email"]
  callback_urls = concat(
    ["${aws_apigatewayv2_api.web.api_endpoint}/v1/auth/callback"],
    [for domain in aws_apigatewayv2_domain_name.dashboard : "https://${domain.domain_name}/v1/auth/callback"]
  )
  prevent_user_existence_errors = "ENABLED"
}
resource "aws_elasticache_subnet_group" "web" {
  name       = local.name
  subnet_ids = var.subnets
}
resource "aws_security_group" "redis" {
  name_prefix = "scope-redis-"
  vpc_id      = var.vpc
  ingress {
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [var.api_sg]
  }
}
resource "aws_elasticache_replication_group" "web" {
  replication_group_id       = local.name
  description                = "SCOPE queue"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = "cache.t4g.micro"
  num_cache_clusters         = 2
  automatic_failover_enabled = true
  multi_az_enabled           = true
  subnet_group_name          = aws_elasticache_subnet_group.web.name
  security_group_ids         = [aws_security_group.redis.id]
  transit_encryption_enabled = true
  at_rest_encryption_enabled = true
  snapshot_retention_limit   = 7
}
resource "aws_ecs_cluster" "web" { name = local.name }
resource "aws_iam_role" "execution" {
  name               = "${local.name}-execution"
  assume_role_policy = local.task_trust
}
resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
resource "aws_iam_role_policy" "password" {
  role   = aws_iam_role.execution.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = aws_db_instance.web.master_user_secret[0].secret_arn }] })
}
resource "aws_iam_role_policy" "desktop_turn" {
  count = var.desktop == null ? 0 : 1
  role  = aws_iam_role.execution.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = var.desktop.turn_secret_arn
  }] })
}
resource "aws_iam_role_policy" "gcp_pricing" {
  count = var.gcp_billing_secret == null ? 0 : 1
  name  = "gcp-billing-catalog"
  role  = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([{
      Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = var.gcp_billing_secret.arn
      }], var.gcp_billing_secret.kms_key_arn == null ? [] : [{
      Effect = "Allow", Action = "kms:Decrypt", Resource = var.gcp_billing_secret.kms_key_arn
      Condition = { StringEquals = {
        "kms:ViaService"                  = "secretsmanager.${var.region}.amazonaws.com"
        "kms:EncryptionContext:SecretARN" = var.gcp_billing_secret.arn
      } }
    }])
  })
}
resource "aws_iam_role" "api" {
  name               = "${local.name}-api"
  assume_role_policy = local.task_trust
}
resource "aws_iam_role_policy" "api" {
  role = aws_iam_role.api.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = "sts:AssumeRole", Resource = "arn:aws:iam::*:role/scope-customer/*" },
    { Effect = "Allow", Action = ["pricing:GetProducts", "ec2:DescribeSpotPriceHistory", "ec2:DescribeInstanceTypes", "ec2:DescribeInstanceTypeOfferings"], Resource = "*" }
  ] })
}
resource "aws_cloudwatch_log_group" "web" {
  name              = "/scope/${local.name}"
  retention_in_days = 30
}
locals {
  env = {
    API_HOST                      = "0.0.0.0", API_PORT = "3001", PGHOST = aws_db_instance.web.address,
    SCOPE_PUBLIC_ORIGIN           = local.public_origin,
    SCOPE_TRUST_GATEWAY_CLIENT_IP = "true",
    SCOPE_API_BASE_URL            = local.public_origin,
    SCOPE_TRUSTED_PRINCIPAL       = aws_iam_role.api.arn,
    SCOPE_OIDC_CLIENT_ID          = aws_cognito_user_pool_client.web.id,
    SCOPE_MCP_CLIENT_ID           = try(aws_cognito_user_pool_client.mcp[0].id, ""),
    SCOPE_MCP_CLAUDE_CLIENT_ID    = try(aws_cognito_user_pool_client.browser_mcp["claude"].id, ""),
    SCOPE_MCP_CHATGPT_CLIENT_ID   = try(aws_cognito_user_pool_client.browser_mcp["chatgpt"].id, ""),
    SCOPE_MCP_OAUTH_DOMAIN        = "https://${aws_cognito_user_pool_domain.web.domain}.auth.${var.region}.amazoncognito.com",
    SCOPE_OIDC_ISSUER             = "https://cognito-idp.${var.region}.amazonaws.com/${aws_cognito_user_pool.users.id}",
    REDIS_URL                     = "rediss://${aws_elasticache_replication_group.web.primary_endpoint_address}:6379"
  }
  logs = { logDriver = "awslogs", options = { "awslogs-group" = aws_cloudwatch_log_group.web.name, "awslogs-region" = var.region, "awslogs-stream-prefix" = "task" } }
  backend = {
    essential        = true, image = var.images.api, environment = [for k, v in local.env : { name = k, value = v }],
    secrets          = [for key, field in { PGUSER = "username", PGPASSWORD = "password" } : { name = key, valueFrom = "${aws_db_instance.web.master_user_secret[0].secret_arn}:${field}::" }],
    logConfiguration = local.logs
  }
}
resource "aws_ecs_task_definition" "web" {
  # Keep the previous revision available for rollback. AWS cannot scope
  # DeregisterTaskDefinition to this task family.
  skip_destroy = true
  lifecycle {
    create_before_destroy = true
  }
  family                   = local.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 1024
  memory                   = 2048
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.api.arn
  container_definitions = jsonencode([
    merge(local.backend, {
      name         = "api"
      command      = ["node", "packages/db/hosted.mjs", "api"]
      portMappings = [{ containerPort = 3001 }]
      environment = concat(local.backend.environment, var.desktop == null ? [] : [
        { name = "SCOPE_DESKTOP_TURN_URL", value = var.desktop.turn_url },
        { name = "SCOPE_DESKTOP_IMAGES", value = jsonencode(var.desktop.images) }
      ])
      secrets = concat(local.backend.secrets, var.desktop == null ? [] : [
        { name = "SCOPE_DESKTOP_TURN_SECRET", valueFrom = var.desktop.turn_secret_arn }
        ], var.gcp_billing_secret == null ? [] : [{
          name      = "SCOPE_GCP_BILLING_KEY"
          valueFrom = var.gcp_billing_secret.json_key == null ? var.gcp_billing_secret.arn : "${var.gcp_billing_secret.arn}:${var.gcp_billing_secret.json_key}::"
      }])
    }),
    merge(local.backend, { name = "webhooks", command = ["node", "packages/db/hosted.mjs", "webhooks"] }),
    { name = "dashboard", essential = true, image = var.images.dashboard, portMappings = [{ containerPort = 3000 }], environment = [{ name = "API_URL", value = "http://127.0.0.1:3001" }], logConfiguration = local.logs }
  ])

}
resource "aws_ecs_service" "web" {
  name                              = local.name
  cluster                           = aws_ecs_cluster.web.id
  task_definition                   = aws_ecs_task_definition.web.arn
  desired_count                     = 2
  launch_type                       = "FARGATE"
  wait_for_steady_state             = true
  health_check_grace_period_seconds = 120
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets         = var.subnets
    security_groups = [var.api_sg]
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.web.arn
    container_name   = "dashboard"
    container_port   = 3000
  }
  dynamic "load_balancer" {
    for_each = aws_lb_target_group.mcp
    content {
      target_group_arn = load_balancer.value.arn
      container_name   = "api"
      container_port   = 3001
    }
  }
  depends_on = [aws_lb_listener.web, aws_lb_listener_rule.mcp, aws_iam_role_policy.password, aws_iam_role_policy.gcp_pricing, aws_iam_role_policy_attachment.execution]
}
resource "aws_cloudwatch_metric_alarm" "unhealthy" {
  alarm_name          = "${local.name}-unavailable"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  comparison_operator = "LessThanThreshold"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  dimensions          = { LoadBalancer = aws_lb.web.arn_suffix, TargetGroup = aws_lb_target_group.web.arn_suffix }
  treat_missing_data  = "breaching"
  alarm_actions       = [var.alerts]
}
output "url" { value = local.public_origin }
output "principal" { value = aws_iam_role.api.arn }
