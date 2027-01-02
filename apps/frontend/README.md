# SCOPE Dashboard

The React, TypeScript, Tailwind and Next.js console for the SCOPE API. The GPU marketplace and pricing calculator are public. Sign in with your workspace email for jobs, deployments, usage and settings.

## Use your existing SCOPE installation

From the SCOPE repository root, follow the [local development guide](../../docs/local-development.md) to set up PostgreSQL, Redis, and a workspace key. Use Node.js 22 and pnpm 8.15.9.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

The dashboard opens at http://127.0.0.1:5173 and proxies `/v1` to the API at `http://127.0.0.1:3000`. If your API is already running, use `pnpm dev:dashboard`. To use a different API, set `API_URL` in `apps/frontend/.env.development.local`. To use a different dashboard port, run `pnpm --filter @scope/dashboard dev --port 5174`. Set `BROWSER=none` for a terminal-only server.

The public marketplace opens without credentials. **Continue with email** opens hosted SCOPE. Use the seeded key for local API or CLI calls. In a hosted workspace, Settings lets administrators issue and revoke scoped CLI keys.

For a second HTTP API process alongside a running SCOPE installation, run `pnpm build` and the following commands from the repository root. Point the dashboard's `.env.development.local` at `API_URL=http://127.0.0.1:3001`. The primary process continues scheduling jobs, so use the same backend revision for both processes when deploying.

```powershell
$env:API_PORT = '3001'
$env:API_HOST = '127.0.0.1'
$env:SCOPE_API_BACKGROUND_TASKS = 'false'
node --env-file=.env apps/api/dist/index.js
```

Run the companion SCOPE API revision with `/v1/usage/analytics`, `/v1/keys`, job search filters and authenticated output links. The dashboard reflects the current tenant and the inventory reported by its API. Missing GPU quotes appear as dashes. The calculator compares cloud prices per GPU-hour. Jobs and usage display estimated provider compute costs. SCOPE charges no platform fee.

## Deploy to Vercel

1. Import the SCOPE repository into Vercel. Set the project root to `apps/frontend`, enable access to files outside the root directory, and select the Next.js preset and Node.js 22. Use the repository pnpm lockfile.
2. Set `API_URL` to the HTTPS origin of your SCOPE API in Vercel's project environment variables. Set it separately for Production and Preview if they use different backends. The dashboard proxies requests under `/v1` to that origin.
3. Deploy and open a GPU detail link. By default, email sign-in opens the public hosted SCOPE workspace. For email sign-in to your own deployment, configure the API contract below, set `NEXT_PUBLIC_AUTH_MODE=session`, and redeploy. Verify access by opening a private page.

To preview the production build locally, set `API_URL` in `.env.local`, then run `pnpm build` and `pnpm start`.

## Public search and link previews

Set `NEXT_PUBLIC_SITE_URL` to the installation’s HTTPS origin **when building the public release**. For the hosted SCOPE site, use `https://scope.imagica.co.in`. Leave it unset for local and preview builds. Rebuild when changing the primary domain.

The homepage, marketplace, pricing calculator, and known GPU detail pages have canonical URLs and social previews. The server reads anonymous catalog data from `API_URL` so GPU links and specifications appear in HTML. Workspace and login pages carry `noindex`. Public builds advertise the catalog sitemap at `/robots.txt`. After verifying domain ownership in a search engine’s webmaster tools, submit `/sitemap.xml` there.

### Hosted identity contract

The browser sends a same-origin session cookie in session mode. The API must implement:

- `GET /v1/auth/login?returnTo=/local/path` to start identity-provider sign-in, redeem invitations, validate the local return destination, and redirect back. Configure the callback on the dashboard origin.
- `GET /v1/me` to return workspace identity for a valid session or HTTP 401. Enforce workspace authorization on every private route.
- `POST /v1/auth/logout` to invalidate the session and expire the cookie. Issue a host-only Secure, HttpOnly, SameSite cookie, enforce CSRF protection on mutations, and send private, no-store cache headers on private responses.

Verify cookie forwarding through the deployed proxy. Use an invited staging user to sign in, reload a private deep link, and sign out. Confirm private requests then return 401.

## Getting started in the console

The homepage links to the public GPU marketplace and the workspace. Visitors can compare pricing without a key. Sign in to an existing workspace to deploy a container, review an estimate, and submit a job. Open workspace takes authenticated users to `/overview`.

The homepage and overview link to the public CLI setup guide at `/setup/cli`. It includes a CLI download and copyable terminal commands. The dashboard dev and build scripts compile and package `apps/cli` into `public/downloads/`. Workspace administrators can follow the guide to create a job-runner key. **Find a page** (Ctrl/Cmd+K) searches destinations by task, including CLI setup, logs, costs, and keys.

## Cloud connections API integration

The public `/setup/cloud` guide provides shareable provider sections and the runner archive. The authenticated `/setup/first-job` walkthrough prepares an approved CUDA deployment on a selected AWS connection, requests its on-demand estimate, and submits the job after confirmation. Job details show elapsed execution time, metered cost, the output download, and a repeat command for connected runs with empty input.

Open **Settings → Cloud connections** to prepare account details for AWS, Azure, Google Cloud, CoreWeave, or Lambda. With an API that returns 404 or 501 for the connections collection, the form exports a JSON setup draft for the operator. Drafts contain account identifiers and region. The dashboard keeps form input in memory until the dialog closes.

AWS connections use a workspace IAM role. Google Cloud, Azure, CoreWeave, and Lambda connections download a one-time pairing file for a provider runner. Download the runner from the setup dialog, start it in the provider environment, then test the connection. Provider credentials stay on that runner.

Select a verified billing account in the Run dialog. The dashboard sends its connection ID with the estimate and submission. A paired runner uses its configured on-demand pool. Workspace-default routing also offers provider and region restrictions, checkpoint settings, and flexible batch scheduling when the operator has configured marketplace pools.

## Inspect a run

Open a deployment, choose **Run job**, and expand **Scheduling, budget and webhook** to configure a run. The estimate uses the same placement options as submission. Queue priority and the completion webhook apply on submission. A job's detail page shows its provider state, logs, attempt history, checkpoint information when reported, metered costs, and result download.

**Usage** shows GPU time and estimated cloud compute costs for the selected dates. SCOPE is free. Spot reliability and savings use the API's rolling 30-day measurement window. **Pricing** lists provider compute rates and regional offers. The **GPU marketplace** shows provider feed freshness, operator pool configuration, and published hardware with links to each GPU's regional quotes.

## Development and testing

| Directory | Contents |
| --- | --- |
| `src/pages/` | Next.js routes and page entry points |
| `src/features/` | Public catalog, connected marketplace, GPU sessions, workspace settings, and other workflows |
| `src/components/` | Dashboard shell, navigation and shared interface components |
| `src/lib/` | API client, shared data types, branding and URL helpers |
| `src/server/` | Server-only access to the public GPU catalog |
| `src/styles/` | Global styles and responsive layouts |
| `public/` | Logos, favicon, and search and social preview assets |
| `tests/` | Playwright browser tests |

Run `pnpm build` to type-check and build the application. Run `pnpm test:e2e` for browser checks. Playwright starts the dashboard and a separate hosted-session instance. Install Chromium with `pnpm exec playwright install chromium` or set `CHROMIUM_PATH` to an existing Chrome executable. The public marketplace test needs no credentials. Set `DASHBOARD_TEST_URL` and `DASHBOARD_TEST_KEY` for a disposable workspace to exercise authenticated pages and key management. Set `DASHBOARD_TEST_LOCAL_QUEUE=1` only with an isolated local queue to test job submission, cancellation and re-run.

## Branding and license

Edit `src/lib/brand.ts` to change the product name, accent color, documentation and source links. Logo assets are in `public/`. The [brand license](../../BRAND-LICENSE.md) covers how the marks may identify an independently hosted service. The software uses [Apache-2.0](../../LICENSE).

Dashboard builds serve the project license, attribution, and brand terms at `/licenses/scope.txt`. The build also generates `/licenses/third-party.txt` from the installed production dependencies, including the upstream notices for the self-hosted Geist and IBM Plex Mono fonts and Lucide icons. Container base images and operating-system packages carry their own notices.
