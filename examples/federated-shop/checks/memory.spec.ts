import { expect, test, type Page } from '@playwright/test';

const VISITS = 20;

/** Opens and closes the cart many times, and returns what each visit left behind. */
async function leftByEachVisit(page: Page) {
  const browser = await page.context().newCDPSession(page);
  await browser.send('Performance.enable');
  const count = async () => {
    // What was only just let go of can need a second round.
    for (let i = 0; i < 2; i++) await browser.send('HeapProfiler.collectGarbage');
    const { metrics } = await browser.send('Performance.getMetrics');
    const valueOf = (name: string) => metrics.find((metric) => metric.name === name)!.value;
    return { nodes: valueOf('Nodes'), listeners: valueOf('JSEventListeners') };
  };

  const cart = page.getByRole('heading', { name: 'Cart' });
  const toggle = page.getByRole('button', { name: 'Show or hide the cart' });
  const visit = async (times: number) => {
    for (let i = 0; i < times; i++) {
      await toggle.click();
      await expect(cart).toBeVisible();
      await toggle.click();
      await expect(cart).toBeHidden();
    }
  };

  await page.goto('/');
  await expect(cart).toBeVisible();
  await toggle.click();
  await expect(cart).toBeHidden();
  // The first visits fill caches, which is not a leak.
  await visit(5);
  const before = await count();
  await visit(VISITS);
  const after = await count();
  return {
    nodes: (after.nodes - before.nodes) / VISITS,
    listeners: (after.listeners - before.listeners) / VISITS,
  };
}

test('closing the cart leaves nothing behind', async ({ page }) => {
  const { nodes, listeners } = await leftByEachVisit(page);
  // A real leak adds at least one for every visit.
  expect(nodes).toBeLessThan(0.5);
  expect(listeners).toBeLessThan(0.5);
});

test('the check notices an app that keeps listening', async ({ page }) => {
  await page.addInitScript(() => {
    const remove = window.removeEventListener.bind(window);
    Object.assign(window, {
      removeEventListener: (name: string, listener: EventListener) => {
        if (name !== 'cart:add') remove(name, listener);
      },
    });
  });
  expect((await leftByEachVisit(page)).listeners).toBeGreaterThanOrEqual(1);
});
