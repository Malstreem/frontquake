import { type Page, expect, test } from '@playwright/test';

/** What makes two buttons look the same. Leaves out what depends on the text, such as width. */
const LOOK = [
  'color',
  'background-color',
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'padding',
  'border',
  'border-radius',
];

/** Each look on the page, with the buttons that have it. */
async function looksOfButtons(page: Page): Promise<string[][]> {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Add Tea' })).toBeVisible();
  return page.getByRole('button').evaluateAll((buttons, properties) => {
    const looks = new Map<string, string[]>();
    for (const button of buttons) {
      const style = getComputedStyle(button);
      const look = properties.map((name) => style.getPropertyValue(name)).join('; ');
      looks.set(look, [...(looks.get(look) ?? []), button.textContent]);
    }
    return [...looks.values()];
  }, LOOK);
}

const ALL = ['Add Tea', 'Add Coffee', 'Add Cocoa', 'Show or hide the cart'];

test('buttons look the same in every app', async ({ page }) => {
  expect(await looksOfButtons(page)).toEqual([ALL]);
});

test('the check notices an app with a look of its own', async ({ page }) => {
  await page.route('**/shell/design.css', async (route) => {
    const response = await route.fetch();
    const body = `${await response.text()} #catalogue-area .button { border-radius: 0 }`;
    await route.fulfill({ response, body });
  });
  expect(await looksOfButtons(page)).toEqual([ALL.slice(0, 3), ALL.slice(3)]);
});
