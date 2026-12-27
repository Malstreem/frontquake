import { createRoot } from 'react-dom/client';
import { type Item, announce, type App, hear } from '../contract';

const PRODUCTS = ['Tea', 'Coffee', 'Cocoa'];

function Catalogue({ onAdd }: { readonly onAdd: (name: string) => void }) {
  return PRODUCTS.map((name) => (
    <button key={name} className="button" onClick={() => onAdd(name)}>
      Add {name}
    </button>
  ));
}

export const mount: App['mount'] = (element) => {
  const params = new URLSearchParams(location.search);
  const variant = params.get('variant') ?? 'resend';
  // Tests name their tabs, because something random would make each run different.
  const tab = params.get('tab') ?? crypto.randomUUID();
  const added: Item[] = [];
  const send = (item: Item) => announce('cart:add', item);

  // In the variant `once` this is missing. It is broken: an item is lost if the cart has not
  // loaded yet, because nobody hears the event.
  const stop = variant === 'resend' ? hear('cart:ready', () => added.forEach(send)) : undefined;

  const root = createRoot(element);
  root.render(
    <Catalogue
      onAdd={(name) => {
        const item = { id: `${Date.now()} ${tab}`, name };
        added.push(item);
        send(item);
      }}
    />,
  );
  return () => {
    stop?.();
    root.unmount();
  };
};
