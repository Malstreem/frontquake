import {
  formatComparison,
  type Invariant,
  type PlannedOp,
  type FileRule,
  assertPassed,
  formatReport,
  type Json,
  delay,
  drop,
} from '@frontquake/core';
import { type PageExperiment, type PageRunResult, expect, test } from '@frontquake/playwright';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const CART = join(import.meta.dirname, '../../examples/federated-shop/dist/cart');

/** What the page shows. */
interface Shown {
  readonly cart: string | null;
  readonly items: readonly string[];
  readonly products: number;
}
const shownBy = (state: Json | undefined) => state as unknown as Shown;

const everyAppShows: Invariant = {
  name: 'everyAppShows',
  when: 'final',
  check({ states }) {
    const { cart, products } = shownBy(states.get('shell'));
    const missing = [...(cart ? [] : ['cart']), ...(products === 3 ? [] : ['catalogue'])];
    return missing.length === 0 ? null : `missing on the page: ${missing.join(', ')}`;
  },
};
const everyItemInCart: Invariant = {
  name: 'everyItemInCart',
  when: 'final',
  check({ states, operations }) {
    const added = operations.filter(({ op, outcome }) => op === 'add' && outcome.status === 'ok');
    const expected = added.map(({ args }) => args).join(', ');
    const items = shownBy(states.get('shell')).items.join(', ');
    return items === expected ? null : `added [${expected}], the cart shows [${items}]`;
  },
};

/** The shell `once` leaves a hole if a file is lost. The other one tries again. */
function shop(
  shell: 'once' | 'again',
  seed: number,
  overrides: Partial<PageExperiment> = {},
): PageExperiment {
  return {
    name: `shop, shell ${shell}`,
    seed,
    url: `http://localhost:4319/?shell=${shell}`,
    nodes: ['shell', 'cart', 'catalogue'],
    // The rest belongs to the shell, such as `remoteEntry.js`.
    apps: {
      shell: {},
      cart: { code: '**/cart-app*.js' },
      catalogue: { code: '**/catalogue-app*.js' },
    },
    operations: {
      add: (page, name) => page.getByRole('button', { name: `Add ${String(name)}` }).click(),
    },
    observe: async (page, node) => {
      if (node !== 'shell') return 'loaded';
      const [cart = null] = await page.locator('#cart-area h2').allTextContents();
      const items = await page.locator('#cart-area li').allTextContents();
      return { cart, items, products: await page.locator('#catalogue-area button').count() };
    },
    workload: () => [],
    invariants: [everyAppShows, everyItemInCart],
    ...overrides,
  };
}

const slow: FileRule = { policy: delay({ minMs: 0, maxMs: 1000 }) };
const slowAndLost: PageExperiment['files'] = {
  faults: [slow, { policy: drop({ probability: 0.2 }) }],
};
const buyAll: PageExperiment['workload'] = (rng) =>
  ['Tea', 'Coffee', 'Cocoa'].map((args): PlannedOp => ({
    atMs: rng.int(0, 6000),
    node: 'catalogue',
    op: 'add',
    args,
  }));

const hasLostFile = ({ trace }: PageRunResult) =>
  trace.events.some(({ type }) => type === 'file.failed');

test.describe('a page whose files are slow or lost', () => {
  const [SEEDS, CHUNK] = [20, 5];
  for (let first = 0; first < SEEDS; first += CHUNK) {
    test(`shows every app if the shell tries again, seeds ${first} to ${first + CHUNK - 1}`, async ({
      frontquake,
    }) => {
      const verdicts = new Set<string>();
      for (let seed = first; seed < first + CHUNK; seed++) {
        const once = await frontquake.run(shop('once', seed, { files: slowAndLost }));
        expect(once.verdict, formatReport(once)).toBe(hasLostFile(once) ? 'failed' : 'passed');
        verdicts.add(once.verdict);
        assertPassed(
          await frontquake.run(shop('again', seed, { files: slowAndLost, workload: buyAll })),
        );
      }
      // Otherwise these seeds would prove nothing.
      expect([...verdicts].sort()).toEqual(['failed', 'passed']);
    });
  }

  test('shrinks to the one file that was lost', async ({ frontquake }) => {
    let seed = 0;
    const experiment = () => shop('once', seed, { files: slowAndLost });
    while ((await frontquake.run(experiment())).verdict !== 'failed') seed++;
    const { smallest, only } = await frontquake.shrink(experiment());
    expect(only.faults).toEqual([expect.stringMatching(/^files\/1:drop\//)]);
    const { comparison } = await frontquake.replay(experiment(), smallest.traceFile);
    expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
  });
});

/**
 * Puts a new version of the cart online in the middle of a run. As in most builds, its file gets
 * a new name, and the old one is gone.
 */
function shopWithDeploy(shell: 'once' | 'again', seed: number): PageExperiment {
  let isDeployed = false;
  return shop(shell, seed, {
    files: { faults: [slow] },
    workload: (rng) => [{ atMs: rng.int(0, 1500), node: 'shell', op: 'deploy' }],
    operations: {
      deploy: async () => {
        isDeployed = true;
      },
    },
    prepareContext: async (context) => {
      // Every run starts with the old version.
      isDeployed = false;
      await context.route('**/cart/*.js', async (route) => {
        const file = new URL(route.request().url()).pathname.slice('/cart/'.length);
        if (!isDeployed) return route.fallback();
        if (file === 'cart-app.js') return route.fulfill({ status: 404 });
        // Not from the server, which would say that the old file did not change.
        const old = await readFile(join(CART, file.replace('.v2', '')), 'utf8');
        const body = old.replace('"cart-app"', '"cart-app.v2"').replace('"Cart"', '"New cart"');
        return route.fulfill({ contentType: 'text/javascript', body });
      });
    },
  });
}

const cartOf = ({ trace }: PageRunResult) => {
  const states = trace.events.filter((one) => one.type === 'state.changed' && one.node === 'shell');
  return shownBy((states.at(-1)!.data as { state: Json }).state).cart;
};

/** Whether the page learned the old name of the cart's file, but asked for it too late. */
function deployCameBetween({ trace }: PageRunResult): boolean {
  const steps = trace.events.flatMap(({ type, data }) => {
    if (type === 'op.invoked') return ['deploy'];
    return type === 'file.loaded' ? [(data as { url: string }).url.replace(/.*4319/, '')] : [];
  });
  const [entry, deploy, app] = ['/cart/remoteEntry.js', 'deploy', '/cart/cart-app.js'].map((step) =>
    steps.indexOf(step),
  );
  return entry! < deploy! && deploy! < app!;
}

test.describe('a deploy while the page loads', () => {
  const [SEEDS, CHUNK] = [20, 10];
  for (let first = 0; first < SEEDS; first += CHUNK) {
    test(`does no harm if the shell tries again, seeds ${first} to ${first + CHUNK - 1}`, async ({
      frontquake,
    }) => {
      const verdicts = new Set<string>();
      const carts = new Set<string | null>();
      for (let seed = first; seed < first + CHUNK; seed++) {
        const once = await frontquake.run(shopWithDeploy('once', seed));
        const isHit = deployCameBetween(once);
        expect(once.verdict, formatReport(once)).toBe(isHit ? 'failed' : 'passed');
        verdicts.add(once.verdict);
        const again = await frontquake.run(shopWithDeploy('again', seed));
        assertPassed(again);
        carts.add(cartOf(again));
        // The new version came to the rescue.
        if (isHit) expect(cartOf(again)).toBe('New cart');
      }
      // Otherwise these seeds would prove nothing.
      expect([...verdicts].sort()).toEqual(['failed', 'passed']);
      expect([...carts].sort()).toEqual(['Cart', 'New cart']);
    });
  }

  test('shrinks to the deploy and what was late', async ({ frontquake }) => {
    let seed = 0;
    while ((await frontquake.run(shopWithDeploy('once', seed))).verdict !== 'failed') seed++;
    const { only } = await frontquake.shrink(shopWithDeploy('once', seed));
    expect(only.operations.map(({ op }) => op)).toEqual(['deploy']);
    expect(only.faults.length).toBeLessThanOrEqual(2);
  });
});
