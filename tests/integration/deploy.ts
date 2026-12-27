import type { BrowserContext } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const CART = join(import.meta.dirname, '../../examples/federated-shop/dist/cart');

/**
 * Serves the shop's cart, and a new version of it once that is deployed. As in most builds, its
 * file then gets a new name, and the old one is gone. The new cart has another title, and `change`
 * can change more of its code.
 */
export async function serveCart(
  context: BrowserContext,
  isDeployed: () => boolean,
  change = (code: string) => code,
): Promise<void> {
  await context.route('**/cart/*.js', async (route) => {
    const file = new URL(route.request().url()).pathname.slice('/cart/'.length);
    if (!isDeployed()) return route.fallback();
    if (file === 'cart-app.js') return route.fulfill({ status: 404 });
    // Not from the server, which would say that the old file did not change.
    const old = await readFile(join(CART, file.replace('.v2', '')), 'utf8');
    const body = old.replace('"cart-app"', '"cart-app.v2"').replace('"Cart"', '"New cart"');
    return route.fulfill({ contentType: 'text/javascript', body: change(body) });
  });
}
