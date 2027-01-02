# Self-host SCOPE

For local development, use the Docker Compose quick start. For a shared installation, deploy the API, dashboard, worker, PostgreSQL, and Redis with persistent storage and monitored backups. The hosted AWS example provides a reference deployment. [Quick start](../README.md#quick-start) · [AWS hosted infrastructure](../deploy/hosted/README.md)

## HTTPS and access

- Terminate HTTPS at a trusted proxy or load balancer. Configure the dashboard API upstream and set the API public origin to the exact HTTPS dashboard origin. Set the same HTTPS origin at dashboard build time for public catalog indexing.
- Keep PostgreSQL and Redis on a private network. Restrict administrative access to the host and backup storage. Use dedicated identities and least-privilege roles for the application, workers, and provider accounts.
- Set authentication and production secrets before admitting users. Store provider encryption keys, database credentials, signing material, and runner pairing files in access-controlled secret storage. Keep the same provider encryption keys across API replicas and restarts.
- Keep API background tasks enabled for native session deadlines and reconciliation. Monitor pending stops, provider billing, and worker health. [Threat model](threat-model.md)

## Back up and restore

Back up PostgreSQL and any local or object storage that contains job artifacts. Keep copies of the deployment configuration and the encryption keys needed to read saved provider credentials. Retain the relevant Redis state or document how to recover queued jobs with your deployment. Encrypt backups and restrict their access.

Restore to a separate environment first. Verify sign-in, workspace access, and the ability to retrieve output. Before restarting background tasks in a restored environment, verify how it will reach provider resources, since a backup can contain records for machines that have changed since it was taken.

## Upgrade and rotate secrets

Record current image digests and the database backup point. Review migrations and drain affected workloads before introducing the new release. Apply pending migrations, roll out the API and dashboard together, and verify readiness, sign-in, and GPU catalog access. Test rollback against the post-migration schema before relying on an earlier image. [Release procedure](../deploy/hosted/README.md#release-access)

Rotate ordinary service credentials through your secret store and restart affected components. Provider encryption currently uses a single configured key. Retain that key while credentials encrypted under it still exist. Plan a controlled credential reconnection and verify any running sessions have stopped before changing it. Migration between encryption keys is an open implementation gap.
