import {
  type TraceEventType,
  formatComparison,
  type PlannedOp,
  type FileRule,
  converged,
  type Json,
  delay,
  drop,
} from '@frontquake/core';
import { setTimeout as sleep } from 'node:timers/promises';
import { type PageExperiment, type PageRunResult, test as base, expect } from '../src/index.js';

const test = base.extend({ baseURL: 'http://frontquake.test' });

const TABS = ['ann', 'ben'];
const op = (atMs: number, node: string, name: string): PlannedOp => ({ atMs, node, op: name });
const lose = drop({ probability: 1 });
const upTo = (ms: number) => delay({ minMs: 0, maxMs: ms });

/**
 * The list tells the cart of its own tab, and the carts tell each other. A cart asks the others
 * for their number when it loads, and saves its own after a pause.
 */
const SHOP: Readonly<Record<string, string>> = {
  '/': '<!doctype html><main></main><script type="module" src="/shell.js"></script>',
  '/shell.js': `
    document.title = sessionStorage.visits = Number(sessionStorage.visits ?? 0) + 1;
    import('/cart/app.js');
    import('/list/app.js');`,
  '/list/app.js': `
    await import('/list/part.js');
    const add = Object.assign(document.createElement('button'), { id: 'list' });
    add.textContent = 'Add';
    add.onclick = () => dispatchEvent(new CustomEvent('cart:add'));
    document.querySelector('main').append(add);`,
  '/list/part.js': '',
  '/cart/app.js': `
    let count = 0;
    const output = Object.assign(document.createElement('output'), { id: 'cart' });
    const show = () => { output.textContent = count; };
    const others = new BroadcastChannel('cart');
    others.onmessage = ({ data }) => {
      if (data !== 'hello') count = Math.max(count, data);
      else if (count > 0) others.postMessage(count);
      show();
    };
    others.postMessage('hello');
    addEventListener('cart:add', () => {
      others.postMessage(++count);
      show();
      setTimeout(() => fetch('/save', { method: 'POST' }), 30);
    });
    addEventListener('pagehide', () => navigator.sendBeacon('/left'));
    show();
    document.querySelector('main').append(output);`,
};
/** Shows an old number if it loads late. */
const NOT_ASKING = {
  ...SHOP,
  '/cart/app.js': SHOP['/cart/app.js']!.replace("others.postMessage('hello');", ''),
};

function shop(
  plan: readonly PlannedOp[],
  overrides: Partial<PageExperiment> = {},
  { pages = SHOP, slownessMs = (): number => 0, posts = [] as string[] } = {},
): PageExperiment {
  return {
    name: 'tabs-with-apps',
    seed: 1,
    url: '/',
    tabs: TABS,
    nodes: ['shell', 'cart', 'list'],
    apps: { shell: {}, cart: { code: '**/cart/*.js' }, list: { code: '**/list/*.js' } },
    events: ['cart:*'],
    files: {},
    operations: { add: (page) => page.locator('#list').click() },
    observe: async (page, app) =>
      app === 'cart' ? Number(await page.locator('#cart').textContent()) : page.title(),
    workload: () => plan,
    invariants: [],
    prepareContext: (context) =>
      context.route('http://frontquake.test/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        await sleep(slownessMs());
        if (request.method() === 'POST') {
          posts.push(path);
          return route.fulfill({ status: 200 });
        }
        const body = pages[path];
        if (body === undefined) return route.fulfill({ status: 404 });
        const contentType = path.endsWith('.js') ? 'text/javascript' : 'text/html';
        return route.fulfill({ contentType, body });
      }),
    ...overrides,
  };
}

const events = ({ trace }: PageRunResult, type: TraceEventType, node?: string) =>
  trace.events.filter((event) => event.type === type && (!node || event.node === node));
const states = (result: PageRunResult, node: string) =>
  events(result, 'state.changed', node).map(({ atMs, data }) => [
    atMs,
    (data as { state: Json }).state,
  ]);
const outcomes = (result: PageRunResult) =>
  events(result, 'op.completed').map(({ data }) => (data as { outcome: Json }).outcome);
const files = (result: PageRunResult, node: string) =>
  events(result, 'file.asked', node).map(({ data }) => (data as { file: string }).file);
const passed = { verdict: 'passed', problems: [] };

test.describe('several tabs with several apps', () => {
  for (const controlled of [true, false]) {
    test(`work together, ${controlled ? 'with' : 'without'} the option files`, async ({
      frontquake,
    }) => {
      const urls: string[] = [];
      const readies: string[] = [];
      const operated: string[] = [];
      const experiment = shop([op(100, 'ann/list', 'add'), op(200, 'ben/list', 'add')], {
        url: (tab) => (urls.push(tab), `/?tab=${tab}`),
        operations: {
          add: (page, _args, app) => (operated.push(app), page.locator('#list').click()),
        },
      });
      if (!controlled) delete (experiment as { files?: unknown }).files;
      const ready = async (page: { url(): string }) =>
        void readies.push(new URL(page.url()).search);
      const result = await frontquake.run({
        ...experiment,
        apps: { ...experiment.apps, cart: { code: '**/cart/*.js', ready } },
      });
      expect(result).toMatchObject(passed);
      expect(urls).toEqual(TABS);
      expect(readies).toEqual(['?tab=ann', '?tab=ben']);
      expect(operated).toEqual(['list', 'list']);
      for (const tab of TABS) {
        expect(states(result, `${tab}/cart`).slice(-2)).toEqual([
          [100, 1],
          [200, 2],
        ]);
      }
      // Events stay in their tab.
      const heard = events(result, 'event.received').map(({ atMs, node }) => [atMs, node]);
      expect(heard).toEqual([
        [100, 'ann/cart'],
        [200, 'ben/cart'],
      ]);
    });
  }

  test('have the same clock when they open late', async ({ frontquake }) => {
    const pages = {
      ...SHOP,
      '/cart/app.js': `
        const output = Object.assign(document.createElement('output'), { id: 'cart' });
        output.textContent = Date.now() % 100_000;
        document.querySelector('main').append(output);`,
    };
    const experiment = shop([op(700, 'ben', 'open')], {}, { pages });
    // So that the app runs in the step in which its tab opens.
    delete (experiment as { files?: unknown }).files;
    const result = await frontquake.run(experiment);
    expect(result).toMatchObject(passed);
    // The clock moves a little with every step.
    expect(states(result, 'ann/cart')).toEqual([[0, 1]]);
    expect(states(result, 'ben/cart')).toEqual([[700, 701]]);
  });

  test('have fault rules for one app in one tab', async ({ frontquake }) => {
    const faults: FileRule[] = [
      { policy: delay({ minMs: 500, maxMs: 500 }), match: { node: 'ben/cart' } },
    ];
    const result = await frontquake.run(shop([], { files: { faults } }));
    expect(result).toMatchObject(passed);
    expect(states(result, 'ann/cart').at(-1)).toEqual([0, 0]);
    expect(states(result, 'ben/cart')).toEqual([
      [0, null],
      [500, 0],
    ]);
  });
});

test.describe('a tab with several apps', () => {
  for (const how of ['close', 'crash', 'reload'] as const) {
    test(`goes away and comes back as a whole: ${how}`, async ({ frontquake }) => {
      const posts: string[] = [];
      const plan = [
        op(100, 'ann/list', 'add'),
        op(110, 'ann', how),
        ...(how === 'reload' ? [] : [op(300, 'ann', 'open')]),
        op(500, 'ann/list', 'add'),
      ];
      const result = await frontquake.run(shop(plan, {}, { posts }));
      expect(result).toMatchObject(passed);
      const apps = ['ann/shell', 'ann/cart', 'ann/list'];
      expect(events(result, 'node.closed').map(({ node }) => node)).toEqual(apps);
      expect(events(result, 'node.opened').map(({ node }) => node)).toEqual(apps);
      // The timer of the first life never fires. Only the second one saves.
      expect(posts).toEqual(how === 'crash' ? ['/save'] : ['/left', '/save']);
      expect(files(result, 'ann/cart')).toEqual(['ann/cart/f1', 'ann/cart/2.f1']);
      // Session storage survives a reload only.
      expect(states(result, 'ann/shell').at(-1)![1]).toBe(how === 'reload' ? '2' : '1');
      // It asked the other tab for the number that it had forgotten.
      expect(states(result, 'ann/cart').at(-1)).toEqual([500, 2]);
      expect(states(result, 'ben/cart').at(-1)).toEqual([500, 2]);
    });
  }

  test('can go away while its files are on their way', async ({ frontquake }) => {
    const faults = [{ policy: delay({ minMs: 100, maxMs: 100 }) }];
    const plan = [
      op(50, 'ann', 'reload'),
      op(200, 'ann', 'reload'),
      op(250, 'ben', 'crash'),
      op(260, 'ben', 'open'),
      op(900, 'ann/list', 'add'),
    ];
    const result = await frontquake.run(shop(plan, { files: { faults } }));
    expect(result).toMatchObject(passed);
    // Each time it asks for the shell first, and the files of the life before never arrive.
    expect(files(result, 'ann/shell')).toEqual(
      ['f1', '2.f1', '3.f1'].map((id) => `ann/shell/${id}`),
    );
    const arrived = events(result, 'file.loaded', 'ann/shell').map(({ atMs }) => atMs);
    expect(arrived).toEqual([0, 150, 300]);
    expect(states(result, 'ben/cart').at(-1)).toEqual([900, 1]);
  });

  test('keeps what a test has set up on its page', async ({ frontquake }) => {
    const served: string[] = [];
    const plan = [op(5, 'ann/shell', 'mock'), op(10, 'ann', 'reload'), op(20, 'ann', 'reload')];
    const result = await frontquake.run(
      shop(plan, {
        operations: {
          mock: async (page) => {
            await page.route('**/list/part.js', (route) => {
              served.push('part');
              return route.fallback();
            });
          },
        },
      }),
    );
    expect(result).toMatchObject(passed);
    expect(served).toEqual(['part', 'part']);
  });

  test('is useful alone too', async ({ frontquake }) => {
    const plan = [op(0, 'ann/list', 'add'), op(5, 'ann', 'reload'), op(10, 'ann/list', 'add')];
    const result = await frontquake.run(shop(plan, { tabs: ['ann'] }));
    expect(result).toMatchObject(passed);
    expect(states(result, 'ann/cart').at(-1)).toEqual([10, 1]);
  });

  test('stays blank if its first file is lost, until it is reloaded', async ({ frontquake }) => {
    const faults = [
      { policy: lose, match: { url: '**/shell.js' }, window: { fromMs: 0, untilMs: 400 } },
    ];
    const plan = [
      op(300, 'ben', 'open'),
      op(350, 'ben/list', 'add'),
      op(500, 'ben', 'reload'),
      op(600, 'ben/list', 'add'),
    ];
    const result = await frontquake.run(shop(plan, { files: { faults } }));
    expect(result).toMatchObject(passed);
    expect(states(result, 'ben/shell')).toEqual([
      [300, null],
      [500, null],
      [500, '1'],
    ]);
    expect(outcomes(result)[1]).toEqual({ status: 'failed', reason: 'ben/list is not loaded' });
    expect(states(result, 'ben/cart').at(-1)).toEqual([600, 1]);
    // The first tab opened before any fault could happen.
    expect(states(result, 'ann/cart').at(-1)).toEqual([600, 1]);
  });
});

test.describe('loading an app in one of several tabs', () => {
  test('waits for the workload, and happens by itself once the tab is back', async ({
    frontquake,
  }) => {
    const plan = [
      op(100, 'ben', 'open'),
      op(200, 'ben/cart', 'load'),
      op(300, 'ben/cart', 'load'),
      op(400, 'ben', 'reload'),
      op(500, 'ben/cart', 'load'),
      op(600, 'ben', 'close'),
      op(700, 'ben/cart', 'load'),
    ];
    const result = await frontquake.run(shop(plan));
    expect(result).toMatchObject(passed);
    expect(states(result, 'ann/cart')[0]).toEqual([0, null]);
    const asked = events(result, 'file.asked', 'ben/cart').map(({ atMs }) => atMs);
    expect(asked).toEqual([200, 400]);
    const failed = (reason: string) => ({ status: 'failed', reason: `ben/cart is ${reason}` });
    expect(outcomes(result).filter((_, i) => [2, 4, 6].includes(i))).toEqual([
      failed('already loaded'),
      failed('already loaded'),
      failed('closed'),
    ]);
  });
});

/** Files, messages and answers are late, and some files of a tab that opens are lost. */
const random = (seed: number, tabOps: readonly PlannedOp[], faults: readonly FileRule[]) =>
  shop(
    [],
    {
      seed,
      workload: (rng) => [
        ...tabOps,
        ...Array.from({ length: 6 }, () => {
          const tab = TABS[rng.int(0, 1)]!;
          return op(rng.int(0, 2500), `${tab}/list`, 'add');
        }),
      ],
      faults: [{ policy: upTo(200) }],
      network: { faults: [{ policy: upTo(200) }] },
      files: { faults: [{ policy: upTo(400) }, ...faults] },
    },
    // Not from the seed, on purpose.
    { slownessMs: () => Math.random() * 10 },
  );

test.describe('the same seed gives the same trace 20 times', () => {
  const firstIsLost = {
    policy: lose,
    match: { node: 'ben', url: '**/shell.js' },
    window: { fromMs: 0, untilMs: 1200 },
  };
  const ways: Record<string, readonly [plan: readonly PlannedOp[], faults?: readonly FileRule[]]> =
    {
      'close and open': [[op(900, 'ann', 'close'), op(1300, 'ann', 'open')]],
      'crash and open': [[op(900, 'ann', 'crash'), op(1300, 'ann', 'open')]],
      reload: [[op(900, 'ann', 'reload')]],
      'reload while files are on their way': [
        [op(900, 'ann', 'reload'), op(1000, 'ann', 'reload')],
      ],
      'open late': [[op(1000, 'ben', 'open')]],
      'open late without the first file, then reload': [
        [op(1000, 'ben', 'open'), op(1500, 'ben', 'reload')],
        [firstIsLost],
      ],
      'open late with lost files': [
        [op(700, 'ben', 'open'), op(1500, 'ben', 'reload')],
        [{ policy: drop({ probability: 0.3 }) }],
      ],
    };
  for (const [name, [tabOps, faults = []]] of Object.entries(ways)) {
    test(`with ${name}`, async ({ frontquake }) => {
      // Twenty runs take 20 seconds here, and several times as long on a small machine.
      test.setTimeout(180_000);
      const experiment = random(7, tabOps, faults);
      const recorded = await frontquake.run(experiment);
      expect(recorded).toMatchObject(passed);
      if (faults.length > 0) expect(events(recorded, 'file.failed')).not.toEqual([]);
      for (let i = 1; i < 20; i++) {
        const { comparison } = await frontquake.replay(experiment, recorded.trace);
        expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
      }
    });
  }
});

test.describe('a cart that loads late', () => {
  const late = (seed: number, pages: typeof SHOP) =>
    shop(
      [],
      {
        seed,
        workload: (rng) => [
          op(rng.int(0, 1500), 'ben', 'open'),
          ...[1, 2].map(() => op(rng.int(500, 3000), 'ann/list', 'add')),
        ],
        files: { faults: [{ policy: upTo(1000) }] },
        invariants: [converged({ app: 'cart' })],
      },
      { pages },
    );

  test('shows an old number, and that shrinks and replays', async ({ frontquake }) => {
    test.setTimeout(120_000);
    let seed = 1;
    while ((await frontquake.run(late(seed, NOT_ASKING))).verdict !== 'failed') seed++;
    const failing = late(seed, NOT_ASKING);
    const { only, smallest } = await frontquake.shrink(failing);
    expect(only.operations.map(({ node, op: name }) => `${node} ${name}`)).toEqual([
      'ben open',
      'ann/list add',
    ]);
    expect(smallest.violations[0]!.message).toBe('nodes disagree: ann/cart=1 ben/cart=0');
    const { comparison } = await frontquake.replay(failing, smallest.traceFile);
    expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
    // The same seed is fine with a cart that asks.
    await frontquake.check(late(seed, SHOP));
  });
});

test.describe('mistakes with tabs of several apps', () => {
  test('need apps, and one that goes without code', async ({ frontquake }) => {
    const { apps, ...without } = shop([]);
    await expect(frontquake.run(without)).rejects.toThrow('The option tabs works only with apps');
    const strict = { ...apps, shell: { code: '**/shell.js' } };
    await expect(frontquake.run(shop([], { apps: strict }))).rejects.toThrow(
      'one app must go without code',
    );
  });

  test('name an app that is not described, or not a node', async ({ frontquake }) => {
    const { shell, cart } = shop([]).apps!;
    const missing = await frontquake.run(shop([], { apps: { shell: shell!, cart: cart! } }));
    expect(missing.problems).toEqual(['apps does not describe list']);
    await expect(frontquake.run(shop([], { nodes: ['shell', 'list'] }))).rejects.toThrow(
      'apps describes cart, which is not a node',
    );
  });

  test('never ask for the code of an app', async ({ frontquake }) => {
    const { apps } = shop([]);
    const wrong = { ...apps, cart: { code: '**/basket/*.js' } };
    const observe = () => Promise.resolve(null);
    const result = await frontquake.run(shop([], { apps: wrong, observe }));
    expect(result.verdict).toBe('errored');
    expect(result.problems).toMatchObject(
      TABS.map((tab) => expect.stringContaining(`Stopping ${tab}/cart failed: The page never`)),
    );
  });

  test('are not reported if another tab, or the same one before, did ask', async ({
    frontquake,
  }) => {
    // Only the first page of a tab asks for the cart, and only one tab does.
    const pages = {
      ...SHOP,
      '/shell.js': `if (location.search === '?tab=ann' && !sessionStorage.seen) import('/cart/app.js');
        sessionStorage.seen = 1; import('/list/app.js');`,
    };
    const url = (tab: string) => `/?tab=${tab}`;
    const result = await frontquake.run(shop([op(10, 'ann', 'reload')], { url }, { pages }));
    expect(result).toMatchObject(passed);
  });
});
