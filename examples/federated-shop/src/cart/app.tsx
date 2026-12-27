import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { type Item, announce, type App, hear } from '../contract';

/**
 * What the carts of several tabs tell each other. One of them may have been open since before the
 * last deploy, so a new version must still understand these messages, and send them.
 */
type Message =
  | { readonly type: 'cart:ask' }
  /** Everything in the cart, which makes up for messages that a tab has missed. */
  | { readonly type: 'cart:items'; readonly items: readonly Item[] };

/** Adds what is new. Order and repetition do not matter, and every tab sorts alike. */
function merge(old: readonly Item[], more: readonly Item[]): readonly Item[] {
  const isNew = ({ id }: Item) => !old.some((item) => item.id === id);
  return [...old, ...more.filter(isNew)].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Keeps the cart the same in every tab. The returned function stops that. */
function connect(show: (items: readonly Item[]) => void): () => void {
  const variant = new URLSearchParams(location.search).get('cart') ?? 'asks';
  let items: readonly Item[] = [];
  const add = (more: readonly Item[]) => show((items = merge(items, more)));

  const others = new BroadcastChannel('cart');
  const send = (message: Message) => others.postMessage(message);
  others.onmessage = ({ data }: MessageEvent<Message>) => {
    if (data.type === 'cart:items') add(data.items);
    if (data.type === 'cart:ask' && items.length > 0) send({ type: 'cart:items', items });
  };
  const stop = hear('cart:add', (item) => {
    add([item]);
    send({ type: 'cart:items', items });
  });
  // In the variant `listens` this is missing. It is broken: a cart that loads late does not show
  // what was added in other tabs before.
  if (variant === 'asks') send({ type: 'cart:ask' });
  announce('cart:ready', null);
  return () => {
    stop();
    others.close();
  };
}

function Cart() {
  const [items, setItems] = useState<readonly Item[]>([]);
  useEffect(() => connect(setItems), []);

  return (
    <>
      <h2>Cart</h2>
      <ul>
        {items.map(({ id, name }) => (
          <li key={id}>{name}</li>
        ))}
      </ul>
    </>
  );
}

export const mount: App['mount'] = (element) => {
  const root = createRoot(element);
  root.render(<Cart />);
  return () => root.unmount();
};
