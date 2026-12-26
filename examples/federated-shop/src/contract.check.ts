/** Checked by the compiler alone, so a team that breaks the contract cannot build. */
import type * as cart from './cart/app';
import type * as catalogue from './catalogue/app';
import { announce, type App } from './contract';

type Keeps<Contract, Implementation extends Contract> = Implementation;
export type Apps = [Keeps<App, typeof cart>, Keeps<App, typeof catalogue>];

export function mistakes() {
  // @ts-expect-error The name of a product is a text.
  announce('cart:add', { name: 'Tea' });
  // @ts-expect-error No app knows this event.
  announce('cart:added', 'Tea');
}
