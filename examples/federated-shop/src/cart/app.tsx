import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { announce, hear, type App } from '../contract';

function Cart() {
  const [items, setItems] = useState<readonly string[]>([]);

  useEffect(() => {
    const stop = hear('cart:add', (name) => setItems((old) => [...old, name]));
    announce('cart:ready', null);
    return stop;
  }, []);

  return (
    <>
      <h2>Cart</h2>
      <ul>
        {items.map((name, i) => (
          <li key={i}>{name}</li>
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
