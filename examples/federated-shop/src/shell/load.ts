import type { App } from '../contract';
// Nothing here uses them, but this puts them into the shell. See webpack.config.js.
import 'react/jsx-runtime';
import 'react-dom/client';

export type AppName = 'cart' | 'catalogue';

/** What the `remoteEntry.js` of an app leaves on the page. */
interface Container {
  init(sharedLibraries: unknown): Promise<void>;
  get(module: './app'): Promise<() => App>;
}

declare const __webpack_init_sharing__: (scope: 'default') => Promise<void>;
declare const __webpack_share_scopes__: { readonly default: unknown };

const RETRY_MS = 1000;
const loaded: Partial<Record<AppName, App>> = {};

/**
 * Loads an app. This does by hand what webpack does for `import('cart/app')`, because webpack
 * remembers that a `remoteEntry.js` failed and never asks for it again.
 */
export async function load(name: AppName): Promise<App> {
  return (loaded[name] ??= await loadContainer(name));
}

/** Tries again until all files of the app have arrived, or nobody wants it any more. */
export async function loadUntilItWorks(
  name: AppName,
  onFailure: () => void,
  signal: AbortSignal,
): Promise<App> {
  for (;;) {
    signal.throwIfAborted();
    try {
      return await load(name);
    } catch {
      onFailure();
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}

async function loadContainer(name: AppName): Promise<App> {
  // A fresh one each time. After a deploy, the old one asks for files that are gone.
  await addScript(`/${name}/remoteEntry.js`);
  const container = (window as unknown as Record<AppName, Container>)[name];
  await __webpack_init_sharing__('default');
  await container.init(__webpack_share_scopes__.default);
  return (await container.get('./app'))();
}

function addScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      reject(new Error(`Cannot load ${src}`));
    };
    document.head.append(script);
  });
}
