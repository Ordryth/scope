import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

test('a signed-out visitor can install desktop MCP and find each browser client', async ({page, request}) => {
  const origin = 'http://127.0.0.1:5189';
  await page.route(origin + '/v1/me', route => route.fulfill({status:401,json:{}}));
  let ready = false;
  await page.route(origin + '/v1/mcp/setup', route => ready
    ? route.fulfill({json:{endpoint:origin+'/v1/mcp',clients:{claude:'claude-public',chatgpt:'chatgpt-public'}}})
    : route.fulfill({status:404,json:{}}));
  await page.goto(origin + '/setup/mcp');
  await expect(page.getByText('The hosted connector is unavailable.', {exact:false})).toBeVisible();
  const {version} = JSON.parse(readFileSync(new URL('../../mcp/package.json', import.meta.url), 'utf8'));
  const archive = '/downloads/scope-mcp-' + version + '.tgz';
  await expect(page.getByText('scope-mcp setup --origin', {exact:false})).toContainText(origin + archive);
  const tarball = await request.get(origin + archive);
  expect(tarball.ok()).toBe(true);
  expect((await tarball.body()).subarray(0,2).toString('hex')).toBe('1f8b');
  ready = true;
  await page.getByRole('button',{name:'Check again'}).click();
  await expect(page.getByText('claude-public', {exact:true})).toBeVisible();
  await expect(page.getByText('chatgpt-public', {exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'Check ChatGPT access'})).toBeVisible();
});
