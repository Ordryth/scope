import { expect, test } from '@playwright/test';

test('marketplace search matches spaced model names and fractional VRAM minimums', async ({ page }) => {
  const type = 'a100-80gb';
  await page.route('**/v1/gpus{,?*}', route => route.fulfill({
    json: { gpus: [{ type, name: 'NVIDIA A100-80GB', vram: 80, bestPrice: null, bestSpotPrice: null }] },
  }));
  await page.route('**/v1/pricing', route => route.fulfill({ json: { offers: [] } }));
  await page.route('**/v1/hardware', route => route.fulfill({
    json: { providers: [{ provider: 'aws', models: [{ type, model: 'A100', series: 'p4de', vram: 80, unit: 'GB' }] }] },
  }));
  await page.goto('/gpus');
  await page.getByRole('searchbox').fill('A100 80 GB');
  await expect(page.getByRole('link', { name: 'A100-80GB' })).toBeVisible();
  const filtered = page.waitForRequest(req => new URL(req.url()).searchParams.get('vram') === '8');
  await page.getByLabel('Min VRAM (GB)').fill('7.5');
  await filtered;
  await expect(page.getByRole('link', { name: 'A100-80GB' })).toBeVisible();
  await page.getByRole('button', { name: 'Hardware', exact: true }).click();
  await expect(page.getByRole('link', { name: 'A100', exact: true })).toBeVisible();
});
test('Google Cloud distinguishes Spot quotes from reservation-only hardware', async ({ page }) => {
  await page.route('**/v1/gpus{,?*}', route => route.fulfill({ json: { gpus: [
    { type: 'b200', name: 'NVIDIA B200', vram: 180, bestPrice: null,
      bestSpotPrice: { provider: 'gcp', region: 'us-central1', price: 5.72 } },
    { type: 'gb200', name: 'NVIDIA GB200', vram: 186, bestPrice: null, bestSpotPrice: null,
      purchaseNote: { text: 'Reservation or commitment required', source: 'https://docs.cloud.google.com/compute/docs/accelerator-optimized-machines' } },
  ] } }));
  await page.route('**/v1/pricing', route => route.fulfill({ json: { offers: [] } }));
  await page.goto('/gpus');
  await page.getByRole('combobox', { name: 'Provider', exact: true }).selectOption('gcp');
  await expect(page.getByRole('link', { name: 'Reservation or commitment required' })).toBeVisible();
  await page.getByRole('button', { name: 'View Spot quote' }).click();
  await expect(page.getByRole('combobox', { name: 'Purchase model' })).toHaveValue('spotPrice');
  await expect(page.getByRole('row').filter({ hasText: 'B200' }).filter({ hasText: 'us-central1' })).toContainText('$5.72');
});
test('the homepage opens when browser storage is blocked', async ({ page }) => {
  await page.addInitScript(() => {
    for (const name of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(window, name, {
        get() { throw new DOMException('Storage is blocked', 'SecurityError'); },
      });
    }
  });
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Browse GPUs' })).toBeVisible();
});

test('a visitor reaches the marketplace and pricing without a workspace', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/start');
  await page.getByRole('link', { name: 'Browse GPU marketplace' }).click();
  await expect(page).toHaveURL(/\/gpus$/);
  await expect(page.getByRole('heading', { name: 'GPU marketplace' })).toBeVisible();
  await page.getByRole('button', { name: 'Open navigation' }).press('Enter');
  await page.getByRole('link', { name: 'Pricing', exact: true }).press('Enter');
  await expect(page).toHaveURL(/\/pricing$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('workspace shortcuts create an operator key and preview an on-demand submission', async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem('compute.console.key:' + location.origin, 'test-session'),
  );
  const deploy = {
    id: 'dep_demo',
    name: 'Demo model',
    status: 'active',
    gpuType: 'a10g',
    createdAt: new Date().toISOString(),
    gpuCount: 1,
    timeoutSeconds: 300,
  };
  let access = '',
    estimate: unknown,
    submitted: unknown;
  await page.route('**/v1/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    let json: unknown;
    switch (pathname) {
      case '/v1/me':
        json = { org: { name: 'Example', id: 'org_demo' }, key: 'Test' };
        break;
      case '/v1/keys':
        if (route.request().method() === 'POST') {
          access = route.request().postDataJSON().access;
          json = { key: 'sample-secret' };
        } else json = { keys: [], current: 'k' };
        break;
      case '/v1/deployments':
        json = { data: [deploy], pageInfo: { hasMore: false } };
        break;
      case '/v1/deployments/dep_demo':
        json = deploy;
        break;
      case '/v1/jobs/estimate':
        estimate = route.request().postDataJSON();
        json = {
          recommendation: { provider: 'aws', region: 'us-east-1', instanceType: 'g5.xlarge' },
          estimates: [
            {
              eligible: true,
              provider: 'aws',
              region: 'us-east-1',
              gpuType: 'a10g',
              instanceType: 'g5.xlarge',
              estimatedCostUsd: 0.03,
              estimatedSeconds: 60,
              isSpot: false,
            },
          ],
        };
        break;
      case '/v1/jobs':
        if (route.request().method() === 'POST') {
          submitted = route.request().postDataJSON();
          json = { id: 'job_test' };
        } else json = { data: [], pageInfo: { hasMore: false } };
        break;
      default:
        return route.fulfill({ status: 404, json: { message: 'Route not found' } });
    }
    return route.fulfill({ json });
  });
  await page.goto('/');
  await expect(page).toHaveURL(/\/overview$/);
  await page.getByRole('button', { name: 'Find a page' }).click();
  await page.getByLabel('Search dashboard pages').fill('Connect the CLI');
  await page.getByLabel('Search dashboard pages').press('Enter');
  await expect(page.getByText('org_demo', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Create a job-runner key' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('my-cli');
  await dialog.getByRole('button', { name: 'Create key' }).click();
  await expect.poll(() => access).toBe('operate');
  await page.goto('/deployments/dep_demo');
  await page.getByRole('button', { name: 'Run job' }).click();
  await dialog.getByLabel('GPU purchase option').selectOption('onDemand');
  await expect(dialog.locator('p').filter({ hasText: /AWS.*us-east-1.*On-demand/ })).toBeVisible();
  await dialog.getByText('Compare returned estimates').click();
  await expect(dialog.getByRole('cell', { name: 'a10g g5.xlarge' })).toBeVisible();
  expect(estimate).toMatchObject({ deploymentId: 'dep_demo', options: { allowSpot: false } });
  await dialog.getByText('Scheduling, budget and webhook').click();
  await dialog.getByLabel('Placement strategy').selectOption('batch');
  await dialog.getByLabel('Batch deadline').fill('7200');
  await dialog.getByLabel('Maximum estimated job cost').fill('2.50');
  await dialog.getByLabel('Queue priority').fill('101');
  await expect(dialog.getByRole('button', { name: 'Submit job' })).toBeDisabled();
  await dialog.getByLabel('Queue priority').fill('5');
  await dialog.getByLabel('Completion webhook URL').fill('https://example.org/completion');
  const options = { allowSpot: false, mode: 'batch', withinSeconds: 7200, maxCostUsd: 2.5 };
  await expect.poll(() => estimate).toMatchObject({ deploymentId: 'dep_demo', options });
  expect(estimate).not.toHaveProperty('webhookUrl');
  expect(submitted).toBeUndefined();
  await dialog.getByRole('button', { name: 'Submit job' }).click();
  await expect
    .poll(() => submitted)
    .toMatchObject({
      deploymentId: 'dep_demo',
      priority: 5,
      webhookUrl: 'https://example.org/completion',
      options,
    });
});
