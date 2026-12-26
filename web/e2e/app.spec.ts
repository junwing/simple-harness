import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

async function login(page: Page, password = 'S3cret-Password') {
  await page.goto('/');
  await page.getByLabel('用户名').fill('alice');
  await page.getByLabel('密码').fill(password);
  await page.getByRole('button', { name: '登录' }).click();
}

async function loginAndCreateSession(page: Page) {
  await login(page);
  await expect(page.getByRole('button', { name: '新建会话' })).toBeVisible();
  await page.getByRole('button', { name: '新建会话' }).click();
  await expect(page.getByPlaceholder(/输入消息/)).toBeEnabled();
}

test('登录失败提示统一文案，成功进入主界面', async ({ page }) => {
  await login(page, 'wrong-password');
  await expect(page.getByRole('alert')).toHaveText('用户名或密码错误');
  await page.getByLabel('密码').fill('S3cret-Password');
  await page.getByRole('button', { name: '登录' }).click();
  await expect(page.getByText('Alice')).toBeVisible();
  await expect(page.getByText('gpt-4o-mini')).toBeVisible();
});

test('普通对话、工具调用、刷新后历史回放', async ({ page }) => {
  await loginAndCreateSession(page);
  const textarea = page.getByPlaceholder(/输入消息/);
  await textarea.fill('hello e2e');
  await textarea.press('Enter');
  await expect(page.locator('.markdown')).toContainText('echo: hello e2e');
  await expect(page.getByRole('button', { name: '发送' })).toBeVisible();

  await textarea.fill('[tool]');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.locator('.tool-name')).toHaveText('read_file');
  await expect(page.locator('.tool-pre').last()).toContainText('hello e2e');
  await expect(page.getByText('tool done')).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeVisible();

  await page.reload();
  await expect(page.getByRole('button', { name: '新建会话' })).toBeVisible();
  await page.locator('.session-select').first().click();
  await expect(page.locator('.markdown').first()).toContainText('echo: hello e2e');
  await expect(page.locator('.tool-name')).toHaveText('read_file');
});

test('取消慢响应后显示已取消并可继续发送', async ({ page }) => {
  await loginAndCreateSession(page);
  const textarea = page.getByPlaceholder(/输入消息/);
  await textarea.fill('[slow]');
  await textarea.press('Enter');
  const stop = page.getByRole('button', { name: '停止' });
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(page.getByText('已取消')).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeVisible();
  await page.getByPlaceholder(/输入消息/).fill('after cancel');
  await page.getByPlaceholder(/输入消息/).press('Enter');
  await expect(page.locator('.markdown').last()).toContainText('echo: after cancel');
});

test('页面在 CSP 下无安全策略违规与控制台错误', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __cspViolations: string[] }).__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
        `${event.violatedDirective} ${event.blockedURI}`,
      );
    });
  });
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    // 未登录时 /api/me 的 401 属于预期鉴权探测，不计入控制台错误
    if (message.type() === 'error' && !message.text().includes('status of 401')) {
      consoleErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => {
    consoleErrors.push(error.message);
  });

  await loginAndCreateSession(page);
  const textarea = page.getByPlaceholder(/输入消息/);
  await textarea.fill('csp check');
  await textarea.press('Enter');
  await expect(page.locator('.markdown').last()).toContainText('echo: csp check');

  const violations = await page.evaluate(
    () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
  );
  expect(violations).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('用户输入与 Markdown 渲染不执行脚本', async ({ page }) => {
  await loginAndCreateSession(page);
  const textarea = page.getByPlaceholder(/输入消息/);
  const payload = '<img src=x onerror="window.__xss=1"> [bad](javascript:alert(1))';
  await textarea.fill(payload);
  await textarea.press('Enter');
  await expect(page.getByRole('button', { name: '发送' })).toBeVisible();
  await expect(page.locator('.markdown').last()).toContainText('echo:');
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  expect(await page.locator('img[onerror]').count()).toBe(0);
  expect(await page.locator('a[href^="javascript"]').count()).toBe(0);
  await expect(page.locator('.user-text').last()).toHaveText(payload);
  await expect(page.locator('.markdown').last()).toContainText('echo:');
});
