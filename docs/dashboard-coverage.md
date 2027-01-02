# Backend features in the dashboard

Use this map to find the browser workflow for a SCOPE API feature. API paths in the table are relative to `/v1`.

| Backend routes | Where to use them | Availability |
| --- | --- | --- |
| `/me`, `/auth/login`, `/auth/callback`, `/auth/logout` | Sign in or out. Settings shows the workspace, identity, and configured deployment image repository. | Self-hosted installations accept API keys. Hosted identity uses a browser redirect and a session cookie. |
| `/keys`, `/keys/:id` | Settings → API keys. List, issue, or revoke a key. CLI setup links to key creation. | Requires administrator access. |
| `/cloud-connections`, `/:id/test` and `/:id` beneath that collection, `/runner/source.tar.gz` | Settings → Cloud connections. Connect AWS, or pair a Google Cloud, Azure, CoreWeave, Lambda, or RunPod runner. Test or disconnect the account. | The API must enable workspace connections. Operator-managed installations can export a setup draft. |
| `/cloud-connections/:id/first-job` | Setup → Run your first GPU job. Select a verified connection and review the hardware and estimate before submitting. | Requires an approved CUDA smoke image. Paired runners must be online. |
| `/hardware`, `/gpus`, `/gpus/:type`, `/providers`, `/pricing` | Marketplace filters published models and compares regional quotes. GPU detail shows provider specifications. Pricing estimates compute costs at provider rates. | Public browsing. A published model can appear before a regional quote or execution pool exists. |
| `/deployments`, `/deployments/:id` | Deployments → create, find by exact name or slug, inspect, edit, pause, resume, or delete. Advanced configuration accepts environment, GPU count, VRAM, timeout, and scaling settings. | The dashboard registers a container image. The CLI can also build an image locally and push it. |
| `/jobs/estimate`, `/jobs` | Run job or Re-run → select the billing account, inspect estimates, supply JSON input, and submit. Expand scheduling options for placement, purchase policy, budgets, batch deadlines, checkpoint settings, priority, and webhook. | The selected execution environment determines supported options. Paired runners use their configured on-demand pool. |
| `/jobs`, `/jobs/:id`, `/:id/logs`, `/:id/output`, `/:id/cancel` beneath `/jobs` | Jobs → filter history, inspect status and attempt history, follow logs, download completed output, cancel, or re-run. | The API supplies CloudWatch logs for AWS and attempt events for supported marketplace jobs. Log availability varies by executor. |
| `/usage`, `/usage/breakdown`, `/usage/analytics`, `/usage/spot` | Overview and Usage → select dates, inspect GPU counts, GPU time, provider and deployment costs, export deployment usage, and view measured spot reliability. | The GPU table uses the same breakdown included in `/usage`. Spot metrics have their own rolling 30-day window. |

## Background operations

Runners poll for work and report results through `/v1/runners/:id/poll` and `/v1/runners/:id/jobs/:jobId`. AWS completion callbacks use `/v1/jobs/:id/batch-completion`. Their effects appear in job state, output, and usage. Operators can check API liveness and dependency readiness directly at `/health` and `/ready`.

Checkpoint creation, retries, queue reconciliation, webhook delivery, usage recording, and infrastructure provisioning run outside the browser. The infrastructure guides cover provisioning. [Deployment documentation](../deploy/README.md)
