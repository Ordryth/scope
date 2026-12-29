# Cloud workers can reach this SCOPE completion endpoint even with a local API.
resource "aws_sqs_queue" "completions" {
  name                      = "${local.name}-completions"
  sqs_managed_sse_enabled   = true
  message_retention_seconds = 86400
}
resource "aws_iam_role" "callback" {
  name = "${local.name}-${var.region}-callback"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "apigateway.amazonaws.com" } }]
  })
}
resource "aws_iam_role_policy" "enqueue" {
  role = aws_iam_role.callback.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = "sqs:SendMessage", Resource = aws_sqs_queue.completions.arn }
  ] })
}
resource "aws_apigatewayv2_api" "callback" {
  name          = "${local.name}-completions"
  protocol_type = "HTTP"
}
resource "aws_apigatewayv2_integration" "callback" {
  api_id                 = aws_apigatewayv2_api.callback.id
  integration_type       = "AWS_PROXY"
  integration_subtype    = "SQS-SendMessage"
  credentials_arn        = aws_iam_role.callback.arn
  payload_format_version = "1.0"
  request_parameters     = { QueueUrl = aws_sqs_queue.completions.url, MessageBody = "$request.body" }
}
resource "aws_apigatewayv2_route" "callback" {
  api_id             = aws_apigatewayv2_api.callback.id
  route_key          = "POST /v1/batch-completions"
  authorization_type = "AWS_IAM"
  target             = "integrations/${aws_apigatewayv2_integration.callback.id}"
}
resource "aws_apigatewayv2_stage" "callback" {
  api_id      = aws_apigatewayv2_api.callback.id
  name        = "$default"
  auto_deploy = true
}
resource "aws_iam_role_policy" "worker_callback" {
  role = module.iam.job_role_name
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = "execute-api:Invoke", Resource = "${aws_apigatewayv2_api.callback.execution_arn}/$default/POST/v1/batch-completions" }
  ] })
}
resource "aws_iam_role_policy" "receive" {
  role = module.iam.api_role_name
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["sqs:ReceiveMessage", "sqs:DeleteMessage"], Resource = aws_sqs_queue.completions.arn }
  ] })
}
