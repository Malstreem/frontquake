import {
  formatComparison,
  type TraceEvent,
  type Invariant,
  type PlannedOp,
  assertPassed,
  formatReport,
  converged,
  type Json,
  delay,
} from '@frontquake/core';
import { type PageExperiment, type PageRunResult, expect, test } from '@frontquake/playwright';
import { serveCart } from './deploy.js';

/** What a cart shows. */
interface Shown {
  readonly title: string;
  readonly items: readonly string[];
}
const itemsIn = (state: Json) => (state as unknown as Shown | null)?.items ?? [];

const add = (atMs: number, tab: string, args: string): PlannedOp => ({
  atMs,
  node: `${tab}/catalogue`,
  op: 'add',
  args,
});

/** Without this, carts that all lost the same item would agree. */
const everyItemInSomeCart: Invariant = {
  name: 'everyItemInSomeCart',
  when: 'final',
  check({ states, operations }) {
    const shown = [...states.values()].flatMap(itemsIn);
    const lost = operations.filter(
      ({ op, args, outcome }) =>
        op === 'add' && outcome.status === 'ok' && !shown.includes(String(args)),
    );
    return lost.length === 0 ? null : `lost ${lost.map(({ args }) => args).join(', ')}`;
  },
};

/** The shop in two tabs. The cart that `listens` does not ask the other tab what is in the cart. */
function shop(
  cart: 'asks' | 'listens',
  seed: number,
  overrides: Partial<PageExperiment> = {},
): PageExperiment {
  return {
    name: `shop in two tabs, cart ${cart}`,
    seed,
    url: (tab) => `http://localhost:4319/?tab=${tab}&cart=${cart}`,
    tabs: ['ann', 'ben'],
    nodes: ['shell', 'catalogue', 'cart'],
    apps: {
      shell: {},
      catalogue: { code: '**/catalogue-app*.js' },
      cart: { code: '**/cart-app*.js' },
    },
    events: ['cart:*'],
    operations: {
      add: (page, name) => page.getByRole('button', { name: `Add ${String(name)}` }).click(),
    },
    observe: async (page, app) => {
      if (app !== 'cart') return null;
      const title = await page.locator('#cart-area h2').textContent();
      return { title, items: await page.locator('#cart-area li').allTextContents() };
    },
    // Ben opens a second tab while Ann shops.
    workload: (rng) => [
      { atMs: rng.int(0, 1500), node: 'ben', op: 'open' },
      add(rng.int(500, 3000), 'ann', 'Tea'),
      add(rng.int(500, 3000), 'ann', 'Coffee'),
      add(rng.int(2000, 4000), 'ben', 'Cocoa'),
    ],
    faults: [{ policy: delay({ minMs: 0, maxMs: 200 }) }],
    files: { faults: [{ policy: delay({ minMs: 0, maxMs: 1000 }) }] },
    invariants: [converged({ app: 'cart', select: itemsIn }), everyItemInSomeCart],
    ...overrides,
  };
}

const didAdd = ({ type, data }: TraceEvent) => {
  if (type !== 'op.completed') return false;
  const { op, outcome } = data as { op: string; outcome: { status: string } };
  return op === 'add' && outcome.status === 'ok';
};

/** Whether Ann added something, but nothing more once Ben's cart was listening. */
function benMissedAnItem({ trace: { events } }: PageRunResult): boolean {
  const added = events.filter((event) => event.node === 'ann/catalogue' && didAdd(event));
  const listening = events.find(
    ({ type, node }) => type === 'endpoint.opened' && node === 'ben/cart',
  );
  return added.length > 0 && added.at(-1)!.seq < listening!.seq;
}

const [SEEDS, CHUNK] = [20, 5];

test.describe('a second tab whose cart loads late', () => {
  for (let first = 0; first < SEEDS; first += CHUNK) {
    test(`shows everything if it asks, seeds ${first} to ${first + CHUNK - 1}`, async ({
      frontquake,
    }) => {
      const verdicts = new Set<string>();
      for (let seed = first; seed < first + CHUNK; seed++) {
        const listens = await frontquake.run(shop('listens', seed));
        const expected = benMissedAnItem(listens) ? 'failed' : 'passed';
        expect(listens.verdict, formatReport(listens)).toBe(expected);
        verdicts.add(expected);
        assertPassed(await frontquake.run(shop('asks', seed)));
      }
      // Otherwise these seeds would prove nothing.
      expect([...verdicts].sort()).toEqual(['failed', 'passed']);
    });
  }

  test('shrinks to one item and the second tab', async ({ frontquake }) => {
    let seed = 0;
    while ((await frontquake.run(shop('listens', seed))).verdict !== 'failed') seed++;
    const { smallest, only } = await frontquake.shrink(shop('listens', seed));
    expect(only.operations.map(({ node, op }) => `${node} ${op}`).sort()).toEqual([
      'ann/catalogue add',
      'ben open',
    ]);
    const { comparison } = await frontquake.replay(shop('listens', seed), smallest.traceFile);
    expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
  });

  test('gives the same trace in 20 of 20 runs, also if a tab is reloaded', async ({
    frontquake,
  }) => {
    test.setTimeout(180_000);
    const { workload } = shop('asks', 1);
    const reload = { atMs: 2500, node: 'ann', op: 'reload' };
    const experiment = shop('asks', 1, {
      workload: (rng, nodes) => [...workload(rng, nodes), reload],
      // Ben's cart is not there yet when Ann reloads, so nobody remembers what she had added.
      invariants: [converged({ app: 'cart', select: itemsIn })],
    });
    const recorded = await frontquake.check(experiment);
    for (let i = 1; i < 20; i++) {
      const { comparison } = await frontquake.replay(experiment, recorded.trace);
      expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
    }
  });
});

/** Renames a message, which the cart of a tab from before the deploy does not understand. */
const rename = (code: string) => code.replaceAll('cart:items', 'cart:content');

function shopWithDeploy(seed: number, change?: (code: string) => string): PageExperiment {
  let isDeployed = false;
  const { operations, workload } = shop('asks', seed);
  return shop('asks', seed, {
    name: `shop in two tabs, ${change ? 'renamed message' : 'same messages'}`,
    workload: (rng, nodes) => [
      ...workload(rng, nodes),
      { atMs: rng.int(0, 2500), node: 'ann/shell', op: 'deploy' },
    ],
    operations: {
      ...operations,
      deploy: async () => {
        isDeployed = true;
      },
    },
    prepareContext: async (context) => {
      // Every run starts with the old version.
      isDeployed = false;
      await serveCart(context, () => isDeployed, change);
    },
  });
}

/** Whether one tab ended with the old cart and the other with the new one. */
function haveTwoVersions({ trace: { events } }: PageRunResult): boolean {
  const titles = ['ann/cart', 'ben/cart'].map((cart) => {
    const states = events.filter(({ type, node }) => type === 'state.changed' && node === cart);
    return (states.at(-1)!.data as unknown as { state: Shown }).state.title;
  });
  return titles[0] !== titles[1];
}

test.describe('an old and a new version of the cart in two tabs', () => {
  for (let first = 0; first < SEEDS; first += CHUNK) {
    test(`agree if they send the same messages, seeds ${first} to ${first + CHUNK - 1}`, async ({
      frontquake,
    }) => {
      const verdicts = new Set<string>();
      for (let seed = first; seed < first + CHUNK; seed++) {
        const renamed = await frontquake.run(shopWithDeploy(seed, rename));
        const expected = haveTwoVersions(renamed) ? 'failed' : 'passed';
        expect(renamed.verdict, formatReport(renamed)).toBe(expected);
        verdicts.add(expected);
        const same = await frontquake.run(shopWithDeploy(seed));
        assertPassed(same);
        expect(haveTwoVersions(same)).toBe(haveTwoVersions(renamed));
      }
      // Otherwise these seeds would prove nothing.
      expect([...verdicts].sort()).toEqual(['failed', 'passed']);
    });
  }

  test('shrinks to one item and the deploy', async ({ frontquake }) => {
    let seed = 0;
    while ((await frontquake.run(shopWithDeploy(seed, rename))).verdict !== 'failed') seed++;
    const { only } = await frontquake.shrink(shopWithDeploy(seed, rename));
    expect(only.operations.map(({ op }) => op).sort()).toEqual(['add', 'deploy']);
  });
});
