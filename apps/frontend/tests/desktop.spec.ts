import { expect, test } from '@playwright/test';

test('launch from a priced offer, export work and stop the session', async ({ page }) => {
  const origin = 'http://127.0.0.1:5189';
  const id = '984c9c7c-75bc-415e-ad35-f6c8ab23727d',
    connectionId = '0d62235d-c9ca-406f-aefe-b47368606570';
  let status = 'running';
  const offer = {
    connectionId,
    gpuType: 'A10G',
    provider: 'aws',
    name: 'Lab GPU',
    region: 'us-east-1',
    instanceType: 'g5.xlarge',
    cards: 1,
    templates: ['video', 'base'],
    vramGb: 24,
    diskGb: 100,
    hourlyUsd: 1.1,
  };
  const session = () => ({
    ...offer,
    id,
    templateId: 'base',
    status,
    autoStopAfterMinutes: 15,
    expiresAt: '2030-01-01T12:00:00Z',
    estimatedTotalCost: 0.01,
    runtimeSeconds: 33,
  });
  await page.route('**/v1/**', (r) => r.fulfill({ status: 404, json: {} }));
  await page.route('**/v1/me', (r) =>
    r.fulfill({
      json: { org: { id: 'org', name: 'Lab' }, user: { role: 'member', email: 'dev@example.org' } },
    }),
  );
  await page.route('**/v1/desktop/templates', (r) =>
    r.fulfill({
      json: [
        { id: 'base', name: 'Base desktop', description: 'XFCE workspace', minVramGb: 8, minDiskGb: 50 },
        { id: 'video', name: 'Video Production', description: 'Video editor', minVramGb: 8, minDiskGb: 100 },
      ],
    }),
  );
  const other = {
    ...offer, name: 'Other account', connectionId: 'd438d956-9392-4667-beaf-90efc665feaf',
    diskGb: 20, hourlyUsd: 0.95,
  };
  await page.route('**/v1/desktop/gpus', (r) =>
    r.fulfill({ json: { connections: [other, offer].map((o) => ({ ...o, id: o.connectionId })), gpus: [other, offer] } }),
  );
  let launched = false;
  await page.route('**/v1/desktop/sessions', (r) => r.fulfill({ json: launched ? [session()] : [] }));
  await page.route('**/v1/desktop/start', (r) => {
    expect(r.request().postDataJSON()).toEqual({
      connectionId,
      maxHourlyUsd: 1.1,
      gpuType: 'A10G',
      instanceType: 'g5.xlarge',
      templateId: 'base',
    });
    launched = true;
    return r.fulfill({ status: 202, json: session() });
  });
  await page.route('**/v1/desktop/sessions/' + id, (r) => r.fulfill({ json: session() }));
  await page.route('**/v1/desktop/sessions/' + id + '/stop', (r) => {
    status = 'stopping';
    return r.fulfill({ json: session() });
  });
  await page.goto(origin + '/desktop');
  const gpus = page.getByRole('list', { name: 'Cloud GPUs' });
  await expect(gpus.getByRole('listitem')).toHaveCount(2);
  await expect(page.getByRole('radio')).toHaveCount(0);
  await expect(page.getByText('Workspace template')).toHaveCount(0);
  await expect(gpus.getByRole('button', { name: 'A10G unavailable' })).toBeDisabled();
  await expect(gpus.getByText('$1.10/hr')).toBeVisible();
  await gpus.getByRole('button', { name: 'Start A10G on Lab GPU in us-east-1' }).click();
  await expect(page.getByRole('link', { name: 'Open desktop in browser' })).toHaveAttribute(
    'href',
    '/desktop/connect/' + id,
  );
  await expect(page.getByRole('link', { name: 'Download Workspace files' })).toHaveAttribute(
    'href',
    '/desktop/connect/' + id + '?download=1',
  );
  await page.goto(origin + '/desktop');
  await expect(page).toHaveURL(origin + '/desktop/' + id);
  await page.getByRole('link', { name: 'All desktops' }).click();
  await expect(page.getByRole('heading', { name: 'Your sessions' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Cloud GPUs' })).toHaveCount(0);
  await page.getByRole('link', { name: /A10G/ }).click();
  await page.getByRole('button', { name: 'Stop desktop' }).click();
  await expect(page.getByRole('button', { name: 'Stop desktop' })).toBeDisabled();
  await expect(page.getByRole('link', { name: 'Open desktop in browser' })).toHaveCount(0);
});

test('a new workspace can find cloud setup on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const templates = [
    { id: 'base', name: 'Base desktop', description: 'Linux workspace', minVramGb: 8, minDiskGb: 50 },
    { id: 'video', name: 'Video Production', description: 'Video editor', minVramGb: 8, minDiskGb: 100 },
  ];
  const responses: Record<string, unknown> = {
    '/v1/me': { org: { id: 'org', name: 'Lab' }, user: { role: 'owner', email: 'admin@example.org' } },
    '/v1/desktop/templates': templates,
    '/v1/desktop/gpus': { connections: [], gpus: [] },
    '/v1/desktop/sessions': [],
    '/v1/cloud-connections': {
      connections: [{ id: 'aws-1', name: 'Lab', provider: 'aws', status: 'verified' }],
    },
  };
  await page.route('**/v1/**', (r) => {
    const path = new URL(r.request().url()).pathname;
    return r.fulfill({ status: path in responses ? 200 : 404, json: responses[path] ?? {} });
  });
  await page.goto('http://127.0.0.1:5189/desktop');
  await expect(page.getByText('Connect a cloud account to see its GPUs.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your sessions' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Cloud connections', exact: true })).toHaveAttribute(
    'href',
    '/settings/cloud-connections',
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
