import { expect, test } from '@playwright/test';

/** Every copy of React DOM reports itself to this hook, which is meant for developer tools. */
const HOOK = '__REACT_DEVTOOLS_GLOBAL_HOOK__';

test('all apps use one copy of React', async ({ page }) => {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(String(error)));
  // Module Federation only warns if an app gets a version that it did not ask for.
  page.on('console', (message) => {
    if (['warning', 'error'].includes(message.type())) problems.push(message.text());
  });
  await page.addInitScript((hook) => {
    const copies: string[] = [];
    Object.assign(window, {
      copies,
      [hook]: {
        supportsFiber: true,
        inject: ({ version }: { version: string }) => copies.push(version),
        onCommitFiberRoot() {},
        onCommitFiberUnmount() {},
        onPostCommitFiberRoot() {},
      },
    });
  }, HOOK);

  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Add Tea' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Cart' })).toBeVisible();
  const copies = await page.evaluate(() => (window as unknown as { copies: string[] }).copies);
  expect(copies, 'versions of the copies of React DOM on the page').toHaveLength(1);
  expect(problems).toEqual([]);
});
