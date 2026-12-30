# Contributing to SCOPE

## Get started

Use the [local development guide](docs/local-development.md) to start the dashboard, API, and worker. The example job runs on a CPU. To find the code for a particular page, route, executor, or command, use the [application directory](apps/README.md).

For changes to job state, database migrations, storage, or queue behavior, use the [package directory](packages/README.md). For Terraform and cloud runners, use the [deployment directory](deploy/README.md).

Open an issue to discuss substantial design changes. For a code change, create a branch and keep the patch focused on one behavior.

## Check your changes

Run these from the repository root with a migrated, disposable PostgreSQL database and Redis instance. Point `DATABASE_URL` and `REDIS_URL` in your local `.env` at those services. The last command loads both URLs so the integration tests run.

```sh
pnpm lint
pnpm typecheck
pnpm build
pnpm exec dotenv -e .env -- pnpm test
```

For dashboard interactions, run `pnpm --filter @scope/dashboard test:e2e`. For changes to Docker job execution, run `pnpm --filter @scope/worker test:docker`. The [frontend guide](apps/frontend/README.md) lists browser setup and test credentials.

Include a regression test for behavior changes. Commit the root pnpm lockfile when dependencies change. For a database schema change, run `pnpm db:generate` and include the generated migration.

## Open a pull request

Describe the change, how to reproduce it and which checks you ran. A repository maintainer reviews the change and merges it after resolving feedback and checking CI. Community participation follows the [code of conduct](CODE_OF_CONDUCT.md). Use the [private security reporting channel](SECURITY.md) for vulnerabilities.

## Licensing contributions

You retain copyright in your contributions. Software and documentation intentionally submitted for inclusion use Apache-2.0 under section 5 of the [project license](LICENSE), unless you explicitly state otherwise. Flag other terms before review. For third-party code, icons, fonts, or data, identify the upstream source, keep its copyright and license text, and include any required notices in the artifact that ships it.

The [SCOPE Brand License](BRAND-LICENSE.md) explains how to refer to SCOPE and use its logo in forks, integrations, and independent services.
