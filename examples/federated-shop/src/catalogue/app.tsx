import { createRoot } from 'react-dom/client';
import { announce, type App, hear } from '../contract';

const PRODUCTS = ['Tea', 'Coffee', 'Cocoa'];

function Catalogue({ onAdd }: { readonly onAdd: (name: string) => void }) {
  return PRODUCTS.map((name) => (
    <button key={name} className="button" onClick={() => onAdd(name)}>
      Add {name}
    </button>
  ));
}

export const mount: App['mount'] = (element) => {
  const variant = new URLSearchParams(location.search).get('variant') ?? 'resend';
  const added: string[] = [];
  const send = (name: string) => announce('cart:add', name);

  // In the variant `once` this is missing. It is broken: an item is lost if the cart has not
  // loaded yet, because nobody hears the event.
  const stop = variant === 'resend' ? hear('cart:ready', () => added.forEach(send)) : undefined;

  const root = createRoot(element);
  root.render(
    <Catalogue
      onAdd={(name) => {
        added.push(name);
        send(name);
      }}
    />,
  );
  return () => {
    stop?.();
    root.unmount();
  };
};
