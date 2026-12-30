# Contributing to SCOPE

## Get started

Use the [local development guide](docs/local-development.md) to start the dashboard, API, and worker. The example job runs on a CPU. To find the code for a particular page, route, executor, or command, use the [application directory](apps/README.md).

For changes to job state, database migrations, storage, or queue behavior, use the [package directory](packages/README.md). For Terraform and cloud runners, use the [deployment directory](deploy/README.md).

Open an issue to discuss substantial design changes. For a code change, create a branch and keep the patch focused on one behavior.

## Check your changes

Run these from the repository root with the local services running:

```sh
pnpm lint
pnpm typecheck
pnpm build
pnpm test
```

For dashboard interactions, run `pnpm --filter @scope/dashboard test:e2e`. For changes to Docker job execution, run `pnpm --filter @scope/worker test:docker`. The [frontend guide](apps/frontend/README.md) lists browser setup and test credentials.

Include a regression test for behavior changes. Commit the root pnpm lockfile when dependencies change. For a database schema change, run `pnpm db:generate` and include the generated migration.

## Open a pull request

Describe the change, how to reproduce it and which checks you ran. Contributions use the project's Apache 2.0 license. Community participation follows the [code of conduct](CODE_OF_CONDUCT.md).
