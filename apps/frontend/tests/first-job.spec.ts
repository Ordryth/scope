import { expect, test } from '@playwright/test';

test('review a verified account and explicitly start and download the CUDA job', async ({ page }) => {
  const origin = 'http://127.0.0.1:5189';
  const id = 'cf537521-6f18-4732-84a7-2a1e33af663f';
  const deploymentId = 'dep_' + id;
  const jobId = 'job_' + id;
  const payload = { deploymentId, connectionId: id, input: {}, options: { mode: 'balanced', allowSpot: false } };
  const account = { id, name: 'Training', provider: 'aws', account: '123456789012', region: 'us-east-1', status: 'verified' };
  const submissionIds: string[] = [];
  await page.route(origin + '/v1/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(3);
    if (path === '/me') return route.fulfill({ json: { org: { name: 'Labs', id: 'org_test' }, user: { role: 'owner' } } });
    if (path === '/cloud-connections') return route.fulfill({ json: { connections: [
      account, { ...account, id: 'pending', status: 'pending', name: 'Unverified' },
      { ...account, id: 'other', name: 'Research' },
    ], canRouteJobs: true } });
    if (path === '/cloud-connections/' + id + '/first-job') return route.fulfill({ json: { deploymentId, image: 'registry/model@sha256:' + 'a'.repeat(64), pools: [{ gpu: 'a10g', vram: 24, instance: 'g5.xlarge' }] } });
    if (path === '/jobs/estimate') {
      expect(route.request().postDataJSON()).toEqual(payload);
      return route.fulfill({ json: { reservedCostUsd: '0.12', attempts: 3, estimates: [{ option: 'balanced', estimatedSeconds: 35, estimatedCostUsd: 0.011, cloudCostUsd: '0.010', scopeFeeUsd: '0.001' }] } });
    }
    if (path === '/jobs' && route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toEqual(payload);
      const key = await route.request().headerValue('idempotency-key');
      expect(key).toMatch(/^[0-9a-f]{32}$/);
      submissionIds.push(key!);
      if (submissionIds.length === 1) return route.abort('connectionreset');
      return route.fulfill({ status: 202, json: { id: jobId } });
    }
    if (path === '/jobs/' + jobId) return route.fulfill({ json: { id: jobId, deploymentId, connectionId: id, status: 'completed', input: {}, execution: { spot: false }, output: { gpuValue: 42 }, outputUrl: 's3://example/output.tar', startedAt: '2026-01-01T01:00:00Z', completedAt: '2026-01-01T01:00:03Z', cost: { totalCostUsd: '0.0009', gpuSeconds: 3 } } });
    if (path.endsWith('/output')) return route.fulfill({ json: { url: origin + '/result.tar' } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.route(origin + '/result.tar', route => route.fulfill({ headers: { 'Content-Disposition': 'attachment; filename="output.tar"' }, body: 'fixture archive' }));
  await page.goto(origin + '/setup/first-job');
  await expect(page.getByRole('option', { name: /Unverified/ })).toHaveCount(0);
  await page.getByLabel('Billing connection').selectOption(id);
  await page.getByRole('button', { name: 'Prepare example and estimate' }).click();
  await expect(page.getByText(/Estimated job cost/)).toContainText('$0.011');
  expect(submissionIds).toHaveLength(0);
  await page.getByRole('button', { name: 'Start billable GPU job' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Check recent jobs' })).toBeVisible();
  await page.reload();
  await page.getByLabel('Billing connection').selectOption(id);
  await page.getByRole('button', { name: 'Prepare example and estimate' }).click();
  await page.getByRole('button', { name: 'Start billable GPU job' }).click();
  await expect(page).toHaveURL(origin + '/jobs/' + jobId);
  expect(submissionIds).toHaveLength(2);
  expect(submissionIds[1]).toBe(submissionIds[0]);
  await expect(page.getByText('3 s', { exact: true })).toBeVisible();
  await expect(page.getByText('$0.0009', { exact: true })).toBeVisible();
  await expect(page.getByText('scope run ' + deploymentId + ' --connection ' + id + ' --no-spot --wait', { exact: true })).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download result', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('output.tar');
});
