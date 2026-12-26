/**
 * What the apps agree on. They share nothing else, apart from React and `design.css`. Teams with
 * a repository each would publish this file as a small package.
 */
export interface ShopEvents {
  /** From the catalogue: put the product with this name in the cart. */
  'cart:add': string;
  /** From the cart: it is empty, and listens from now on. */
  'cart:ready': null;
}

/** What every app offers to the shell. */
export interface App {
  /** Shows the app in an element. The returned function removes it and all that it started. */
  readonly mount: (element: Element) => () => void;
}

export function announce<Name extends keyof ShopEvents>(name: Name, detail: ShopEvents[Name]) {
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

/** Returns a function that stops listening. */
export function hear<Name extends keyof ShopEvents>(
  name: Name,
  listener: (detail: ShopEvents[Name]) => void,
): () => void {
  const receive = (event: Event) => listener((event as CustomEvent<ShopEvents[Name]>).detail);
  window.addEventListener(name, receive);
  return () => window.removeEventListener(name, receive);
}
