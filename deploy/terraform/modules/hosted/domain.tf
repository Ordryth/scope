variable "dashboard_domain" {
  type    = object({ name = string, certificate_arn = string, primary = optional(bool, false) })
  default = null

  validation {
    condition = var.dashboard_domain == null ? true : (
      length(var.dashboard_domain.name) <= 253 &&
      can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z][a-z0-9-]*[a-z0-9]$", var.dashboard_domain.name))
    )
    error_message = "Use a lowercase DNS hostname without a scheme, port, path or trailing dot."
  }
}

locals {
  custom_primary = try(var.dashboard_domain.primary, false)
  public_origin  = local.custom_primary ? "https://${aws_apigatewayv2_api_mapping.dashboard[0].domain_name}" : aws_apigatewayv2_api.web.api_endpoint
}

resource "aws_apigatewayv2_domain_name" "dashboard" {
  count       = var.dashboard_domain == null ? 0 : 1
  domain_name = var.dashboard_domain.name

  domain_name_configuration {
    certificate_arn = var.dashboard_domain.certificate_arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }
}

resource "aws_apigatewayv2_api_mapping" "dashboard" {
  count       = length(aws_apigatewayv2_domain_name.dashboard)
  api_id      = aws_apigatewayv2_api.web.id
  stage       = aws_apigatewayv2_stage.default.name
  domain_name = aws_apigatewayv2_domain_name.dashboard[count.index].domain_name
}

output "dashboard_dns_target" {
  value = try(aws_apigatewayv2_domain_name.dashboard[0].domain_name_configuration[0].target_domain_name, null)
}

variable "dashboard_alias" {
  description = "Optional alternate HTTPS hostname for the primary dashboard."
  type        = object({ name = string, certificate_arn = string })
  default     = null
}
resource "aws_apigatewayv2_domain_name" "alias" {
  count       = var.dashboard_alias == null ? 0 : 1
  domain_name = var.dashboard_alias.name
  domain_name_configuration {
    certificate_arn = var.dashboard_alias.certificate_arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }
  lifecycle {
    precondition {
      condition     = local.custom_primary && var.dashboard_alias.name != try(var.dashboard_domain.name, "")
      error_message = "An alias requires a distinct primary dashboard hostname."
    }
  }
}
resource "aws_apigatewayv2_api_mapping" "alias" {
  count       = length(aws_apigatewayv2_domain_name.alias)
  domain_name = aws_apigatewayv2_domain_name.alias[count.index].domain_name
  api_id      = aws_apigatewayv2_api.web.id
  stage       = aws_apigatewayv2_stage.default.name
}
resource "aws_lb_listener_rule" "alias_redirect" {
  count        = length(aws_apigatewayv2_domain_name.alias)
  listener_arn = aws_lb_listener.web.arn
  priority     = 5
  condition {
    http_header {
      http_header_name = "x-scope-entry-domain"
      values           = [var.dashboard_alias.name]
    }
  }
  condition {
    http_request_method { values = ["GET", "HEAD"] }
  }
  action {
    type = "redirect"
    redirect {
      protocol    = "HTTPS"
      host        = var.dashboard_domain.name
      port        = "443"
      path        = "/#{path}"
      query       = "#{query}"
      status_code = "HTTP_301"
    }
  }
}
output "dashboard_alias_dns_target" {
  value = try(aws_apigatewayv2_domain_name.alias[0].domain_name_configuration[0].target_domain_name, null)
}

# Bookmarks and email sign-in must reach the canonical host before it sets
# host-scoped cookies. Existing API clients and job callbacks keep their URLs.
resource "aws_lb_listener_rule" "legacy_redirect" {
  for_each = local.custom_primary ? {
    login = { priority = 10, paths = ["/v1/auth/login"] }
    pages = { priority = 30, paths = ["/*"] }
  } : {}

  listener_arn = aws_lb_listener.web.arn
  priority     = each.value.priority
  depends_on   = [aws_lb_listener_rule.api_paths]

  condition {
    http_header {
      http_header_name = "x-scope-entry-domain"
      values           = [trimprefix(aws_apigatewayv2_api.web.api_endpoint, "https://")]
    }
  }
  condition {
    path_pattern { values = each.value.paths }
  }
  condition {
    http_request_method { values = ["GET", "HEAD"] }
  }
  action {
    type = "redirect"
    redirect {
      protocol    = "HTTPS"
      host        = var.dashboard_domain.name
      port        = "443"
      path        = "/#{path}"
      query       = "#{query}"
      status_code = each.key == "pages" ? "HTTP_301" : "HTTP_302"
    }
  }
}

resource "aws_lb_listener_rule" "api_paths" {
  count        = local.custom_primary ? 1 : 0
  listener_arn = aws_lb_listener.web.arn
  priority     = 20
  condition {
    path_pattern { values = ["/v1", "/v1/*"] }
  }
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web.arn
  }
}
