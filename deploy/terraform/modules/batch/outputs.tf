output "queue_arn" { value = aws_batch_job_queue.gpu.arn }
output "job_definition_arn" { value = aws_batch_job_definition.worker.arn }
