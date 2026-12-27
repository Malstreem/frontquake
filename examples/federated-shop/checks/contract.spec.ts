import { type Page, expect, test } from '@playwright/test';

/**
 * Each app without the others, as its team would test it. A build that an app is joined with may
 * be newer or older, so the compiler alone cannot promise that they fit together.
 */
async function openWithout(page: Page, missing: string) {
  await page.route(`**/${missing}/remoteEntry.js`, (route) => route.abort());
  await page.goto('/?tab=a');
}

const announce = (
  page: Page,
  name: string,
  detail: { readonly id: string; readonly name: string } | null,
) =>
  page.evaluate(
    ([type, value]) => {
      window.dispatchEvent(new CustomEvent(type, { detail: value }));
    },
    [name, detail] as const,
  );

/** What the page has announced so far. */
async function record(page: Page) {
  await page.addInitScript(() => {
    const heard: unknown[] = [];
    Object.assign(window, { heard });
    for (const name of ['cart:add', 'cart:ready']) {
      window.addEventListener(name, (event) => heard.push([name, (event as CustomEvent).detail]));
    }
  });
  return () => page.evaluate(() => (window as unknown as { heard: unknown[] }).heard);
}

test('the cart says when it is ready and shows what is announced', async ({ page }) => {
  const heard = await record(page);
  await openWithout(page, 'catalogue');
  await expect(page.getByRole('heading', { name: 'Cart' })).toBeVisible();
  await expect.poll(heard).toEqual([['cart:ready', null]]);
  await announce(page, 'cart:add', { id: '2 a', name: 'Tea' });
  await announce(page, 'cart:add', { id: '1 a', name: 'Cocoa' });
  // The catalogue may announce it again.
  await announce(page, 'cart:add', { id: '2 a', name: 'Tea' });
  await expect(page.getByRole('listitem')).toHaveText(['Cocoa', 'Tea']);
});

test('the catalogue announces what is added, and again when a cart is ready', async ({ page }) => {
  const heard = await record(page);
  await openWithout(page, 'cart');
  await page.getByRole('button', { name: 'Add Tea' }).click();
  const tea = ['cart:add', { id: expect.stringMatching(/^\d+ a$/) as unknown, name: 'Tea' }];
  expect(await heard()).toEqual([tea]);
  await announce(page, 'cart:ready', null);
  const [first, , again] = await heard();
  expect(again).toEqual(first);
  expect(await heard()).toHaveLength(3);
});
