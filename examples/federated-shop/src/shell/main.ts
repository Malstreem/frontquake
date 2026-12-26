import './design.css';
import './index.html';

const find = (selector: string) => document.querySelector(selector)!;

const openCart = async () => (await import('cart/app')).mount(find('#cart'));

// Both load at once, so the network decides which app is there first.
void import('catalogue/app').then(({ mount }) => mount(find('#catalogue')));
let closeCart: Promise<() => void> | undefined = openCart();

find('#toggle-cart').addEventListener('click', () => {
  // The cart may still be loading.
  void closeCart?.then((close) => close());
  closeCart = closeCart ? undefined : openCart();
});
