import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
async function session(page: Page) {
  await page.addInitScript(() =>
    localStorage.setItem('compute.console.key:' + location.origin, 'test-session'),
  );
  await page.route('**/v1/**', (r) =>
    r.fulfill({ status: 404, json: { error: { message: 'Route not found' } } }),
  );
  await page.route('**/v1/me', (r) =>
    r.fulfill({ json: { org: { id: 'org_test', name: 'Lab' }, user: null, key: 'Test' } }),
  );
  await page.route('**/v1/keys', (r) => r.fulfill({ json: { current: 'key', keys: [] } }));
}
test('operator-managed API allows a setup draft without registering an account', async ({ page }) => {
  await session(page);
  await page.goto('/settings');
  await page.getByRole('link', { name: /Cloud connections/ }).click();
  await expect(page.getByText(/This API uses operator-managed/)).toBeVisible();
  for (const [name, field] of [
    ['Microsoft Azure', 'Subscription ID'],
    ['Google Cloud', 'Project ID'],
    ['Lambda', 'Registered credential reference'],
    ['CoreWeave', 'Kubernetes namespace'],
  ]) {
    await page.getByRole('button', { name: 'Set up ' + name }).click();
    await expect(page.getByLabel(field)).toBeVisible();
    await page.getByRole('button', { name: 'Close', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Set up Amazon Web Services' }).click();
  await page.getByLabel('Connection name').fill('Training');
  await page.getByLabel('IAM role ARN').fill('arn:aws:iam::123456789012:role/scope-customer/scope-batch');
  await page.getByLabel('Region', { exact: true }).fill('us-east-1');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download setup draft' }).click();
  expect((await download).suggestedFilename()).toBe('aws-connection-draft.json');
});
test('a forbidden response shows the API error', async ({ page }) => {
  await session(page);
  await page.route('**/v1/cloud-connections', (r) =>
    r.fulfill({ status: 403, json: { error: { message: 'Insufficient permission' } } }),
  );
  await page.goto('/settings/cloud-connections');
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Insufficient permission');
  await expect(page.getByText('Download setup draft')).toHaveCount(0);
});
test('proposed API verifies an account, binds job billing and disconnects', async ({ page }) => {
  await session(page);
  let phase = 'absent';
  let submitted: Record<string, unknown> | undefined;
  const connection = () => ({
    id: 'conn_a',
    name: 'Training',
    provider: 'aws',
    account: '123456789012',
    region: 'us-east-1',
    status: phase,
  });
  await page.route('**/v1/cloud-connections', async (r) => {
    if (r.request().method() === 'POST') {
      expect(r.request().postDataJSON().configuration.roleArn).toContain('123456789012');
      phase = 'pending';
      return r.fulfill({ status: 201, json: connection() });
    }
    return r.fulfill({
      json: {
        connections: phase === 'absent' ? [] : [connection()],
        canRouteJobs: true,
        setup: { aws: { instructions: 'Use external ID lab-123.' } },
      },
    });
  });
  await page.route('**/v1/cloud-connections/conn_a/test', (r) => {
    phase = 'verified';
    return r.fulfill({ json: connection() });
  });
  await page.route('**/v1/cloud-connections/conn_a', (r) => {
    expect(r.request().method()).toBe('DELETE');
    phase = 'absent';
    return r.fulfill({ status: 204 });
  });
  await page.route('**/v1/deployments/dep_test', (r) =>
    r.fulfill({
      json: {
        id: 'dep_test',
        name: 'Demo',
        status: 'active',
        createdAt: new Date().toISOString(),
        gpuType: 'a10g',
      },
    }),
  );
  await page.route('**/v1/jobs?**', (r) =>
    r.fulfill({ json: { data: [], pageInfo: { hasMore: false, endCursor: null } } }),
  );
  await page.route('**/v1/jobs', (r) => {
    submitted = r.request().postDataJSON();
    return r.fulfill({ json: { id: 'job_test' } });
  });
  await page.goto('/settings/cloud-connections');
  await page.getByRole('button', { name: 'Set up Amazon Web Services' }).click();
  await expect(page.getByText('Use external ID lab-123.')).toBeVisible();
  await page.getByLabel('Connection name').fill('Training');
  await page.getByLabel('IAM role ARN').fill('arn:aws:iam::123456789012:role/scope-customer/Scope');
  await page.getByLabel('Region', { exact: true }).fill('us-east-1');
  await page.getByRole('button', { name: 'Add connection' }).click();
  await expect(page.getByText('pending', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByText('verified', { exact: true })).toBeVisible();
  await page.goto('/deployments/dep_test');
  await page.getByRole('button', { name: 'Run job', exact: true }).click();
  await page.getByLabel('Cloud account').selectOption('conn_a');
  await expect(page.getByText('Billed to 123456789012 · us-east-1')).toBeVisible();
  await page.getByRole('button', { name: 'Submit job' }).click();
  await expect.poll(() => submitted?.connectionId).toBe('conn_a');
  await page.goto('/settings/cloud-connections');
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm disconnect' }).click();
  await expect(page.getByText('Choose a provider below to add your first account.')).toBeVisible();
});

for (const [provider, name, region] of [
  ['gcp','Google Cloud','us-central1'], ['azure','Microsoft Azure','eastus'],
  ['coreweave','CoreWeave','US-EAST-04'], ['lambda','Lambda','us-west-1'], ['runpod','RunPod','US-KS-2'],
]) {
  test('downloads the pairing and pool configuration for ' + name, async ({page}) => {
    await session(page);
    let created = false;
    const record = {id:'conn_'+provider,name:'GPU runner',provider,region,status:'pending',account:'GPU runner'};
    await page.route('**/v1/cloud-connections', r => {
      if (r.request().method() === 'POST') {
        expect(r.request().postDataJSON()).toEqual({name:record.name,provider,region,configuration:{}});
        created = true;
        return r.fulfill({status:201,json:{...record,pairing:{provider,region,token:'fixture'}}});
      }
      return r.fulfill({json:{connections:created?[record]:[],canRouteJobs:true,supportedProviders:[provider]}});
    });
    await page.route('**/v1/cloud-connections/'+record.id+'/runner-config',
      r=>r.fulfill({json:{pool:{provider,region},hourlyMicros:null}}));
    await page.goto('/settings/cloud-connections');
    await page.getByRole('button',{name:'Set up '+name}).click();
    await page.getByLabel('Connection name').fill(record.name);
    await page.getByLabel('Region',{exact:true}).fill(region);
    const pair = page.waitForEvent('download');
    await page.getByRole('button',{name:'Add connection'}).click();
    expect((await pair).suggestedFilename()).toBe('pairing.json');
    const modal = page.getByRole('dialog');
    const config = page.waitForEvent('download');
    await modal.getByRole('button',{name:'Download runner.json'}).click();
    const file = await config;
    expect(file.suggestedFilename()).toBe('runner.json');
    const stream = await file.createReadStream(), chunks = [];
    for await (const chunk of stream!) chunks.push(chunk);
    expect(JSON.parse(Buffer.concat(chunks).toString()).pool).toEqual({provider,region});
    await modal.getByRole('button',{name:'Done'}).click();
    await expect(page.getByRole('row').filter({hasText:record.name}).getByText('Download runner.json')).toBeVisible();
  });
}

test('sets GPU count when creating a deployment in the dashboard', async ({page}) => {
  await session(page);
  let count: number | undefined;
  await page.route('**/v1/deployments', r=>{
    if(r.request().method() === 'POST') {
      count = r.request().postDataJSON().gpuCount;
      return r.fulfill({status:201,json:{id:'dep_test'}});
    }
    return r.fulfill({json:{data:[],pageInfo:{hasMore:false,endCursor:null}}});
  });
  await page.goto('/deployments?create=1');
  await page.getByLabel('Name',{exact:true}).fill('Parallel GPUs');
  await page.getByLabel('Container image').fill('registry/model@sha256:'+'a'.repeat(64));
  await page.getByLabel('GPUs per job').fill('2');
  await page.getByRole('button',{name:'Save deployment'}).click();
  await expect.poll(()=>count).toBe(2);
});
