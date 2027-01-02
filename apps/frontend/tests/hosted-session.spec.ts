import { expect, test } from '@playwright/test';

test('provider setup leads to the Google Cloud runner and explains empty AWS offers', async ({ page }) => {
  const origin = 'http://127.0.0.1:5189';
  let regionalQuota = 0;
  let launchRequests = 0;
  await page.route(origin + '/v1/**', route => {
    const { pathname: path, searchParams } = new URL(route.request().url());
    if (path === '/v1/sessions/start') launchRequests++;
    if (path === '/v1/marketplace') {
      return route.fulfill({ json: searchParams.get('refresh') === 'true' ? {
        groups: [{ options: [
          { id: 'example', provider: 'aws', gpu: 'A10G', instanceType: 'g5.xlarge', region: 'us-east-1',
            connectionName: 'AWS notebooks', hourlyUsd: 1.006, launch: 'aws', accessModes: ['jupyter'] },
          { id: 'alternative', provider: 'runpod', gpu: 'RTX 4090', instanceType: '4090', region: 'US',
            connectionName: 'RunPod Secure Cloud', hourlyUsd: 1.1, launch: 'runpod', accessModes: ['jupyter'] },
        ] }],
      } : { groups: [], connectedProviders: ['aws'], connections: [{ id: 'aws', name: 'AWS notebooks', issue: 'Price refresh failed.' }] } });
    }
    const responses: Record<string, unknown> = {
      '/v1/me': { org: { id: 'org_demo', name: 'Demo' }, user: { email: 'owner@example.org', role: 'owner' } },
      '/v1/marketplace/connections': { providers: ['aws'], directProviders: ['aws'] },
      '/v1/provider-connections': { connections: [], pricingEnabled: false },
      '/v1/cloud-connections': { connections: [], canRouteJobs: true, supportedProviders: ['gcp'] },
      '/v1/runpod/connection': { connection: null },
      '/v1/aws-notebooks/connection': { enabled: true, connection: { region: 'us-east-1' } },
      '/v1/aws-notebooks/preflight': { enabled: true, connection: { account: '222222222222', region: 'us-east-1',
        availabilityZone: 'us-east-1a', accessModes: ['jupyter'] }, report: {
        checks: { instanceTypes: 'ok', zoneOfferings: 'ok', quotas: 'ok', pricing: 'ok' },
        quotas: { g: regionalQuota, p: 0 }, candidates: [{ id: 'g5.xlarge', name: 'NVIDIA A10G', vcpus: 4,
          regionalQuota, listedInZone: true, hourlyUsd: 1.006 }],
      } },
      '/v1/aws-notebooks/gpus': { gpus: [], emptyReason: 'missing-prices', quotas: { g: 4, p: 0 } },
      '/v1/aws-notebooks/sessions': { sessions: [] },
      '/v1/sessions/workstations': { sessions: [] },
    };
    return Object.hasOwn(responses, path) ? route.fulfill({ json: responses[path] }) : route.fulfill({ status: 404, json: {} });
  });
  await page.goto(origin + '/connect');
  await expect(page.getByRole('link', { name: 'Set up Google Cloud runner' })).toHaveAttribute('href', '/settings/cloud-connections?provider=gcp');
  await page.getByRole('link', { name: 'Google Cloud price comparison' }).click();
  await expect(page.getByRole('link', { name: 'Set up Google Cloud runner' })).toBeVisible();
  await expect(page.getByText(/price comparison connections are unavailable/i)).toBeVisible();
  await expect(page.getByLabel('Service account JSON')).toHaveCount(0);
  await page.getByRole('link', { name: 'Set up Google Cloud runner' }).click();
  await expect(page.getByRole('dialog', { name: 'Google Cloud setup' })).toBeVisible();
  await page.goto(origin + '/runpod');
  await expect(page.getByText(/no matching on-demand prices/)).toBeVisible();
  await expect(page.getByText(/4 G-family vCPUs and 0 P-family vCPUs/)).toBeVisible();
  await expect(page.getByLabel('Runpod API key')).toHaveCount(0);
  await page.getByRole('button', { name: 'Connect Runpod', exact: true }).click();
  await expect(page.getByLabel('Runpod API key')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByLabel('Runpod API key')).toHaveCount(0);
  await page.goto(origin + '/start');
  await expect(page.getByText('AWS notebooks. Price refresh failed.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Check GPU sessions' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'AWS launch check' })).toBeVisible();
  await expect(page.getByText(/us-east-1a/)).toBeVisible();
  await page.getByRole('button', { name: 'Refresh offers' }).click();
  await expect(page.getByRole('combobox', { name: 'GPU offer' })).toHaveValue('example');
  await expect(page.getByText('AWS bills account 222222222222.')).toBeVisible();
  await expect(page.getByRole('button', { name: /Start GPU.*1\.006/ })).toBeDisabled();
  await page.getByRole('button', { name: /Choose RTX 4090/ }).click();
  await expect(page.getByRole('combobox', { name: 'GPU offer' })).toHaveValue('alternative');
  await expect(page.getByText(/RunPod bills the account/)).toBeVisible();
  await page.getByRole('combobox', { name: 'GPU offer' }).selectOption('example');
  regionalQuota = 4;
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(page.getByRole('button', { name: /Start GPU.*1\.006/ })).toBeEnabled();
  expect(launchRequests).toBe(0);
});

test('hosted sign-in preserves a job link, explains a verified queue delay and signs out', async ({
  page,
}) => {
  const origin = 'http://127.0.0.1:5189';
  const job = '/jobs/job_queue_test';
  const queuedAt = new Date(Date.now() - 125000).toISOString();
  let signedIn = false;
  let reason: string | null = null;
  await page.route(origin + '/v1/**', async (route) => {
    const req = route.request();
    expect(req.headers().authorization).toBeUndefined();
    const url = new URL(req.url());
    switch (url.pathname) {
      case '/v1/auth/login':
        expect(url.searchParams.get('returnTo')).toBe(job);
        signedIn = true;
        return route.fulfill({
          status: 302,
          headers: { location: job, 'set-cookie': 'stage=1; HttpOnly; SameSite=Lax; Path=/' },
        });
      case '/v1/auth/logout':
        expect(req.method()).toBe('POST');
        signedIn = false;
        return route.fulfill({ status: 204, headers: { 'set-cookie': 'stage=; Max-Age=0; Path=/' } });
      case '/v1/me':
        return signedIn
          ? route.fulfill({
              json: {
                org: { id: 'org_demo', name: 'Demo' },
                user: { email: 'member@example.org', role: 'member' },
              },
            })
          : route.fulfill({ status: 401, json: {} });
      case '/v1' + job:
        return route.fulfill({
          json: {
            id: 'job_queue_test',
            deploymentId: 'dep_test',
            status: 'queued',
            queuedAt,
            createdAt: queuedAt,
            execution: { spot: true },
            statusReason: reason,
            input: {},
          },
        });
      default:
        return route.fulfill({ json: { messages: [], caughtUp: true, terminal: true } });
    }
  });
  await page.goto(origin + job);
  await expect(page.getByLabel('Workspace API key')).toHaveCount(0);
  await page.getByRole('link', { name: 'Continue with email' }).click();
  await expect(page.getByText(/Queued for 2m/)).toBeVisible();
  await expect(page.getByText(/Last checked by dashboard/)).toBeVisible();
  await expect(page.getByText(/check the GPU quota/)).toHaveCount(0);
  reason = 'Spot GPU quota exceeded';
  await expect(page.getByText(reason)).toBeVisible();
  await expect(page.getByText(/check the GPU quota/)).toBeVisible();
  await page.reload();
  await expect(page.getByText(reason)).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Continue with email' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Job details' })).toHaveCount(0);
});
