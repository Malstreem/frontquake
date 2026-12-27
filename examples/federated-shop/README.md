# Federated shop

A shop made of three apps on one page: a shell, a catalogue and a cart. Module Federation joins them, and each is built as if another team deployed it.

It shows two kinds of tests for microfrontends:

- **Problems that depend on timing.** Frontquake finds these, for a [cart that loads too late](../../tests/integration/shop.spec.ts), for [files that are lost or replaced by a deploy](../../tests/integration/files.spec.ts), and for [two tabs that must show the same cart](../../tests/integration/shop-tabs.spec.ts).
- **Problems that happen every time.** These need no Frontquake. The [checks](checks) find them with Playwright and the compiler, and you can copy them.

## Broken on purpose

The page is correct unless its address asks for a broken version:

| Address | What is broken |
|---|---|
| `/?variant=once` | The catalogue announces each item once. If the cart loads later, the item is lost |
| `/?cart=listens` | The cart does not ask other tabs what is in the cart. If it loads late, it misses what was added there |
| `/?shell=once` | The shell loads each app once. If a file is lost, a part of the page stays empty |

The correct shell tells the user and [tries again](src/shell/load.ts). It loads the apps by hand, because webpack's own `import()` never asks again for a `remoteEntry.js` that failed.

Tests also give each tab a name, such as `/?tab=ann`. Without it, the shop picks a random one, and no two runs would be the same.

## The checks

| Problem | Check | How it works |
|---|---|---|
| A closed app stays in memory | [memory.spec.ts](checks/memory.spec.ts) | Opens and closes the cart 20 times, then counts the DOM nodes and listeners that are left |
| Two copies of React, or versions that do not fit | [react.spec.ts](checks/react.spec.ts) | Counts the copies of React DOM that start on the page, and allows no warnings |
| One team breaks another team's app | [contract.ts](src/contract.ts), [contract.check.ts](src/contract.check.ts), [contract.spec.ts](checks/contract.spec.ts) | The compiler checks events and exports. The tests run each app without the other |
| Downloads grow too big | [size.spec.ts](checks/size.spec.ts) | Gives each app a limit, after compression |
| Apps look different | [design.spec.ts](checks/design.spec.ts) | Compares the styles of all buttons on the page |

The design check compares styles instead of screenshots. Screenshots differ between operating systems, so they need a stored image for each one. The price is that it sees only the elements and styles that it lists.

## Run them

In this repository, after `pnpm install` and `pnpm build`:

```sh
pnpm --filter @frontquake-examples/federated-shop test
```

## Use them in your app

1. Copy the files from `checks/` and `playwright.config.ts`.
2. Change the names of the apps, buttons and headings to yours.
3. In `size.spec.ts`, set the limits a little above what your apps need today.
4. Break each thing once on purpose, to see that its check fails.

The memory check needs an app that can be removed again. Here every app returns a function for that from `mount`. It reads its numbers from Chromium, so it does not run in other browsers.
