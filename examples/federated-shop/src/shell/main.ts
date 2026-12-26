import './design.css';
import './index.html';
import { loadUntilItWorks, type AppName, load } from './load';

const SORRY = 'This part of the shop is not available. Trying again…';

// With `?shell=once` it is broken: one lost file leaves a hole in the page.
const triesOnce = new URLSearchParams(location.search).get('shell') === 'once';

/** Shows an app as soon as it has loaded. The returned function removes it. */
function open(name: AppName): () => void {
  const element = document.querySelector(`#${name}-area`)!;
  const closing = new AbortController();
  let unmount: (() => void) | undefined;

  const show = async () => {
    const sorry = () => {
      if (!closing.signal.aborted) element.textContent = SORRY;
    };
    const app = await (triesOnce ? load(name) : loadUntilItWorks(name, sorry, closing.signal));
    if (closing.signal.aborted) return;
    element.replaceChildren();
    unmount = app.mount(element);
  };
  void show().catch((error: unknown) => {
    // Nobody waits for an app that was closed.
    if (!closing.signal.aborted) throw error;
  });

  return () => {
    closing.abort();
    if (unmount) unmount();
    else element.replaceChildren();
  };
}

// Both load at once, so the network decides which app is there first.
open('catalogue');
let closeCart: (() => void) | undefined = open('cart');

document.querySelector('#toggle-cart')!.addEventListener('click', () => {
  closeCart?.();
  closeCart = closeCart ? undefined : open('cart');
});
