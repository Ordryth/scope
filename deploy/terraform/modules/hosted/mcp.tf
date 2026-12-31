variable "chatgpt_callback_url" {
  description = "Exact OAuth redirect URL shown by ChatGPT when registering the SCOPE app."
  type        = string
  default     = null
  validation {
    condition     = var.chatgpt_callback_url == null ? true : can(regex("^https://chatgpt\\.com/(connector/oauth/[A-Za-z0-9_-]+|connector_platform_oauth_redirect)$", var.chatgpt_callback_url))
    error_message = "Copy the exact HTTPS ChatGPT connector callback URL."
  }
}

resource "aws_cognito_resource_server" "mcp" {
  count        = var.browser_mcp || var.chatgpt_callback_url != null ? 1 : 0
  identifier   = "scope-mcp"
  name         = "SCOPE GPU tools"
  user_pool_id = aws_cognito_user_pool.users.id
  scope {
    scope_name        = "tools"
    scope_description = "Read workspace GPU resources and submit GPU jobs"
  }
}

variable "browser_mcp" {
  description = "Enable public PKCE clients for Claude and ChatGPT browser connectors."
  type        = bool
  default     = false
}

resource "aws_cognito_user_pool_client" "browser_mcp" {
  for_each                             = var.browser_mcp ? toset(["claude", "chatgpt"]) : toset([])
  name                                 = "${local.name}-mcp-${each.key}"
  user_pool_id                         = aws_cognito_user_pool.users.id
  supported_identity_providers         = ["COGNITO"]
  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["${aws_cognito_resource_server.mcp[0].identifier}/tools"]
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH"]
  callback_urls                        = ["${local.public_origin}/v1/mcp/oauth/callback"]
  prevent_user_existence_errors        = "ENABLED"
}

resource "aws_cognito_user_pool_client" "mcp" {
  count                                = var.chatgpt_callback_url == null ? 0 : 1
  name                                 = "${local.name}-chatgpt"
  user_pool_id                         = aws_cognito_user_pool.users.id
  supported_identity_providers         = ["COGNITO"]
  generate_secret                      = true
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["${aws_cognito_resource_server.mcp[0].identifier}/tools"]
  callback_urls                        = [var.chatgpt_callback_url]
  prevent_user_existence_errors        = "ENABLED"
}

resource "aws_lb_target_group" "mcp" {
  count       = var.browser_mcp || var.chatgpt_callback_url != null ? 1 : 0
  port        = 3001
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = var.vpc
  health_check {
    path = "/ready"
  }
}

resource "aws_lb_listener_rule" "mcp" {
  count        = var.browser_mcp || var.chatgpt_callback_url != null ? 1 : 0
  priority     = 15
  listener_arn = aws_lb_listener.web.arn
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.mcp[0].arn
  }
  condition {
    path_pattern {
      values = ["/v1/mcp", "/v1/mcp/*", "/.well-known/oauth-protected-resource/v1/mcp", "/.well-known/oauth-authorization-server"]
    }
  }
}
