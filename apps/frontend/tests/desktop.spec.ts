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
    templates: ['base'],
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
      ],
    }),
  );
  await page.route('**/v1/desktop/offers', (r) => r.fulfill({ json: [offer] }));
  await page.route('**/v1/desktop/sessions', (r) => r.fulfill({ json: [] }));
  await page.route('**/v1/desktop/start', (r) => {
    expect(r.request().postDataJSON()).toMatchObject({
      connectionId,
      maxHourlyUsd: 1.1,
      autoStopAfterMinutes: 15,
      templateId: 'base',
    });
    return r.fulfill({ status: 202, json: session() });
  });
  await page.route('**/v1/desktop/sessions/' + id, (r) => r.fulfill({ json: session() }));
  await page.route('**/v1/desktop/sessions/' + id + '/stop', (r) => {
    status = 'stopping';
    return r.fulfill({ json: session() });
  });
  await page.goto(origin + '/desktop');
  await expect(page.getByText('$1.10 per machine-hour')).toBeVisible();
  await page.getByLabel('Idle shutdown (minutes)').fill('15');
  await page.getByRole('button', { name: 'Start GPU desktop' }).click();
  await expect(page.getByRole('link', { name: 'Open desktop in browser' })).toHaveAttribute(
    'href',
    '/desktop/connect/' + id,
  );
  await expect(page.getByRole('link', { name: 'Download Workspace files' })).toHaveAttribute(
    'href',
    '/desktop/connect/' + id + '?download=1',
  );
  await page.getByRole('button', { name: 'Stop desktop' }).click();
  await expect(page.getByRole('button', { name: 'Stop desktop' })).toBeDisabled();
  await expect(page.getByRole('link', { name: 'Open desktop in browser' })).toHaveCount(0);
});
