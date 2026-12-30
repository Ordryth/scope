# Deploy SCOPE

Choose the guide for the infrastructure you operate.

| Goal | Start here |
| --- | --- |
| Run the dashboard, API, worker, PostgreSQL, and Redis on a laptop | [Local development](../docs/local-development.md) |
| Host the public dashboard, API, database, and email sign-in on AWS | [Hosted control plane](hosted/README.md) |
| Run GPU jobs in an AWS account with Batch, ECR, and S3 | [AWS runner infrastructure](terraform/README.md) |
| Pair a Google Cloud, Azure, CoreWeave, or Lambda environment with a workspace | [Provider runner](provider-runner/RUNNER.md) |
| Configure operator pools, regional price feeds, or spot recovery | [GPU marketplace](marketplace/README.md) and [spot execution](marketplace/spot.md) |

The hosted control plane serves the website. A connected runner supplies the compute for a job. Developers using the public dashboard can go directly to [cloud connections](https://scope.imagica.co.in/settings/cloud-connections).
