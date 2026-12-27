import {
  type TraceEventType,
  formatComparison,
  noUncaughtErrors,
  type Invariant,
  type PlannedOp,
  type FileRule,
  type Json,
  delay,
  drop,
} from '@frontquake/core';
import { type PageExperiment, type PageRunResult, test as base, expect } from '../src/index.js';

const test = base.extend({ baseURL: 'http://frontquake.test' });

const op = (atMs: number, node: string, name: string): PlannedOp => ({ atMs, node, op: name });
const always = (ms: number) => delay({ minMs: ms, maxMs: ms });
const lose = drop({ probability: 1 });

/** The shell opens two apps, which share a library that no app owns. Each has a second file. */
const SHOP: Readonly<Record<string, string>> = {
  '/': '<!doctype html><main></main><script type="module" src="/shell.js"></script>',
  '/shell.js': `
    window.add = (id) => document.querySelector('main').append(
      Object.assign(document.createElement('button'), { id, textContent: id }));
    import('/cart/app.js');
    import('/list/app.js');`,
  '/shared.js': 'export const show = window.add;',
  '/cart/app.js': `
    import { show } from '/shared.js';
    await import('/cart/part.js');
    show('cart');`,
  '/cart/part.js': '',
  '/list/app.js': `import { show } from '/shared.js'; await import('/list/part.js'); show('list');`,
  '/list/part.js': '',
};
/** Loads the cart again until it works. */
const RETRYING = {
  ...SHOP,
  '/shell.js': SHOP['/shell.js']!.replace(
    "import('/cart/app.js');",
    `const attempt = () => import('/cart/app.js').catch(() => setTimeout(attempt, 100));
     attempt();`,
  ),
};

function shop(
  faults: readonly FileRule[] = [],
  overrides: Partial<PageExperiment> = {},
  pages = SHOP,
  slownessMs = () => 0,
): PageExperiment {
  return {
    name: 'files',
    seed: 1,
    url: '/',
    nodes: ['shell', 'cart', 'list'],
    apps: { shell: {}, cart: { code: '**/cart/*.js' }, list: { code: '**/list/*.js' } },
    files: { faults },
    operations: { press: (page, _args, node) => page.locator(`#${node}`).click() },
    observe: (page, node) => page.locator(`#${node}`).count(),
    workload: () => [],
    invariants: [],
    prepareContext: (context) =>
      context.route('http://frontquake.test/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        const body = pages[path];
        await new Promise((resolve) => setTimeout(resolve, slownessMs()));
        if (body === undefined) return route.fulfill({ status: 404, body: 'not found' });
        const contentType = path.endsWith('.js') ? 'text/javascript' : 'text/html';
        return route.fulfill({ contentType, body });
      }),
    ...overrides,
  };
}

const events = ({ trace }: PageRunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type);
const states = (result: PageRunResult, node: string) =>
  events(result, 'state.changed')
    .filter((event) => event.node === node)
    .map(({ atMs, data }) => [atMs, (data as { state: Json }).state]);
const paths = (result: PageRunResult, type: TraceEventType) =>
  events(result, type).map(({ data }) => new URL((data as { url: string }).url).pathname);
const outcomes = (result: PageRunResult) =>
  events(result, 'op.completed').map(({ data }) => (data as { outcome: Json }).outcome);

test.describe('app files', () => {
  test('arrive one by one, each in a step of its own', async ({ frontquake }) => {
    const result = await frontquake.run(shop());
    expect(result).toMatchObject({ verdict: 'passed', problems: [], faults: [] });
    const all = Object.keys(SHOP).filter((path) => path !== '/');
    expect(paths(result, 'file.asked').sort()).toEqual(all.sort());
    expect(paths(result, 'file.loaded')).toEqual(paths(result, 'file.asked'));
    // The shell owns what belongs to no other app.
    const owners = events(result, 'file.asked').map(({ node, data }) => [
      new URL((data as { url: string }).url).pathname,
      node,
    ]);
    expect(Object.fromEntries(owners)).toMatchObject({
      '/shell.js': 'shell',
      '/shared.js': 'shell',
      '/cart/app.js': 'cart',
      '/list/part.js': 'list',
    });
    // The shell is asked for by the page, and the others by a file that arrived.
    const { events: story } = result.trace;
    const causes = events(result, 'file.asked').map(({ cause }) => story[cause!]!.type);
    expect(causes).toEqual(['node.registered', ...Array(all.length - 1).fill('file.loaded')]);
    for (const node of ['cart', 'list']) {
      expect(states(result, node)).toEqual([
        [0, null],
        [0, 1],
      ]);
    }
  });

  test('can be late while the page goes on', async ({ frontquake }) => {
    const result = await frontquake.run(
      shop([{ policy: always(500), match: { url: '**/cart/part.js' } }], {
        workload: () => [
          op(100, 'list', 'press'),
          op(200, 'cart', 'press'),
          op(600, 'cart', 'press'),
        ],
      }),
    );
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(states(result, 'cart')).toEqual([
      [0, null],
      [500, 1],
    ]);
    // One of the cart's files is there at 200 ms, but not all.
    expect(outcomes(result)).toEqual([
      { status: 'ok' },
      { status: 'failed', reason: 'cart is not loaded' },
      { status: 'ok' },
    ]);
  });

  for (const path of ['/cart/app.js', '/cart/part.js']) {
    test(`leave only their app out if ${path} is lost`, async ({ frontquake }) => {
      let readies = 0;
      const experiment = shop([{ policy: lose, match: { url: `**${path}` } }]);
      const cart = {
        code: '**/cart/*.js',
        ready: async () => {
          readies++;
        },
      };
      const result = await frontquake.run({
        ...experiment,
        apps: { ...experiment.apps, cart },
        workload: () => [op(50, 'cart', 'press')],
      });
      // The page never handles the failure, which it learns from the browser as always.
      expect(result).toMatchObject({ verdict: 'passed', problems: [] });
      expect(events(result, 'node.error')).toHaveLength(1);
      expect(states(result, 'cart')).toEqual([[0, null]]);
      expect(states(result, 'list').at(-1)).toEqual([0, 1]);
      expect(outcomes(result)).toEqual([{ status: 'failed', reason: 'cart is not loaded' }]);
      expect(paths(result, 'file.failed')).toEqual([path]);
      expect(readies).toBe(0);
    });
  }

  test('can arrive on another try, and then the app is there', async ({ frontquake }) => {
    let readies = 0;
    const match = { node: 'cart' };
    const experiment = shop(
      [{ policy: lose, match, window: { fromMs: 0, untilMs: 250 } }],
      {},
      RETRYING,
    );
    const ready = async () => {
      readies++;
    };
    const result = await frontquake.run({
      ...experiment,
      apps: { ...experiment.apps, cart: { code: '**/cart/*.js', ready } },
      invariants: [noUncaughtErrors()],
    });
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(events(result, 'file.failed').map(({ atMs }) => atMs)).toEqual([0, 100, 200]);
    expect(states(result, 'cart')).toEqual([
      [0, null],
      [300, 1],
    ]);
    expect(readies).toBe(1);
  });

  test('can come under another name after a deploy', async ({ frontquake }) => {
    const pages: Record<string, string> = {
      ...SHOP,
      '/shell.js': SHOP['/shell.js']!.replace(
        "import('/cart/app.js');",
        "import('/cart/app.js').catch(() => import('/cart/app.v2.js'));",
      ),
      '/cart/app.v2.js': SHOP['/cart/app.js']!,
    };
    delete pages['/cart/app.js'];
    const faults = [{ policy: always(100), match: { node: 'cart' } }];
    const result = await frontquake.run(shop(faults, {}, pages));
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    // The old name, the new one, and the second file.
    expect(states(result, 'cart')).toEqual([
      [0, null],
      [300, 1],
    ]);
  });

  test('do not make up for a lost one if they were already on their way', async ({
    frontquake,
  }) => {
    const pages = {
      ...SHOP,
      '/cart/app.js': "import('/cart/part.js'); import('/cart/slow.js');",
      '/cart/slow.js': '',
    };
    const faults = [
      { policy: lose, match: { url: '**/cart/part.js' } },
      { policy: always(100), match: { url: '**/cart/slow.js' } },
    ];
    const result = await frontquake.run(shop(faults, {}, pages));
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(paths(result, 'file.loaded').at(-1)).toBe('/cart/slow.js');
    expect(states(result, 'cart')).toEqual([[0, null]]);
  });

  test('that several apps need keep all of them out', async ({ frontquake }) => {
    const result = await frontquake.run(shop([{ policy: lose, match: { url: '**/shared.js' } }]));
    expect(result.problems).toEqual([]);
    expect(states(result, 'cart')).toEqual([[0, null]]);
    expect(states(result, 'list')).toEqual([[0, null]]);
    // The shell owns it, but does not need it.
    expect(states(result, 'shell').at(-1)).toEqual([0, 0]);
  });

  test('that a running app asks for later do not take it away', async ({ frontquake }) => {
    const pages = {
      '/': `<!doctype html><button id="shell">x</button><script src="/shell.js"></script>`,
      '/shell.js': `document.querySelector('button').onclick = () => import('/more.js').catch(() => { document.title = 'sorry'; });`,
    };
    const match = { url: '**/more.js' };
    const result = await frontquake.run(
      shop(
        [
          { policy: always(20), match },
          { policy: lose, match },
        ],
        {
          nodes: ['shell'],
          apps: { shell: {} },
          observe: (page) => page.title(),
          workload: () => [
            op(10, 'shell', 'press'),
            op(20, 'shell', 'press'),
            op(50, 'shell', 'press'),
          ],
        },
        pages,
      ),
    );
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(outcomes(result)).toEqual(Array(3).fill({ status: 'ok' }));
    expect(states(result, 'shell')).toEqual([
      [0, null],
      [0, ''],
      [30, 'sorry'],
    ]);
  });

  test('wait until their app may load', async ({ frontquake }) => {
    const result = await frontquake.run(
      shop([{ policy: always(30), match: { node: 'cart' } }], {
        workload: () => [op(400, 'cart', 'load')],
      }),
    );
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    const cart = events(result, 'file.asked').filter(({ node }) => node === 'cart');
    expect(cart.map(({ atMs }) => atMs)).toEqual([400, 430]);
    expect(states(result, 'cart').at(-1)).toEqual([460, 1]);
  });

  for (const [kind, load] of [
    ['a module', "import('/cart/part.js')"],
    [
      'a script element',
      "document.head.append(Object.assign(document.createElement('script'), { src: '/cart/part.js' }))",
    ],
  ] as const) {
    test(`that the server does not have count as failed, for ${kind}`, async ({ frontquake }) => {
      const pages: Record<string, string> = { ...SHOP, '/cart/app.js': load };
      delete pages['/cart/part.js'];
      const experiment = shop([], {}, pages);
      const cart = { code: '**/cart/*.js', ready: () => Promise.reject(new Error('not there')) };
      const result = await frontquake.run({ ...experiment, apps: { ...experiment.apps, cart } });
      expect(result).toMatchObject({ verdict: 'passed', problems: [] });
      expect(paths(result, 'file.asked')).toContain('/cart/part.js');
      expect(states(result, 'cart')).toEqual([[0, null]]);
    });
  }

  test('that did not change since the last try have arrived', async ({ frontquake }) => {
    // The first answer is lost on its way through the page, and the next says "not modified".
    const pages = {
      ...SHOP,
      '/shell.js': `${SHOP['/shell.js']}
        const again = () => document.head.append(
          Object.assign(document.createElement('script'), { src: '/cart/late.js' }));
        again();`,
      '/cart/late.js': '',
    };
    const experiment = shop([], {}, pages);
    const result = await frontquake.run({
      ...experiment,
      prepareContext: async (context) => {
        await experiment.prepareContext!(context);
        await context.route('**/cart/late.js', (route) => route.fulfill({ status: 304 }));
      },
    });
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(states(result, 'cart').at(-1)).toEqual([0, 1]);
  });

  test('may be part of the page itself', async ({ frontquake }) => {
    const pages = {
      '/': `<!doctype html><button id="shell">x</button><script src="/a.js"></script>
        <link rel="modulepreload" href="/b.js"><script type="module" src="/b.js"></script>`,
      '/a.js': `document.title += 'a';`,
      '/b.js': `document.title += 'b';`,
    };
    const single = { nodes: ['shell'], apps: { shell: {} } };
    const result = await frontquake.run(
      shop([], { ...single, observe: (page) => page.title() }, pages),
    );
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(states(result, 'shell').at(-1)).toEqual([0, 'ab']);
    // An app without any file is there from the start.
    const empty = { '/': '<!doctype html><button id="shell">x</button>' };
    const inline = await frontquake.run(shop([], single, empty));
    expect(states(inline, 'shell')).toEqual([[0, 1]]);
  });

  test('belong to an unknown app if no app goes without code', async ({ frontquake }) => {
    const { apps } = shop();
    const strict = { ...apps, shell: { code: '**/shell.js' } };
    const result = await frontquake.run(shop([], { apps: strict }));
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    const shared = events(result, 'file.asked').filter(({ node }) => node === 'unknown');
    expect(shared).toMatchObject([{ data: { file: 'unknown/f1' } }]);
    expect(states(result, 'cart').at(-1)).toEqual([0, 1]);
  });
});

/** Every app loads at some point, and each file is late or lost. */
const RANDOM: readonly FileRule[] = [
  { policy: delay({ minMs: 0, maxMs: 300 }) },
  { policy: drop({ probability: 0.25 }) },
];
const everyAppShows: Invariant = {
  name: 'everyAppShows',
  when: 'final',
  check: ({ states }) =>
    states.get('cart') === 1 ? null : `the cart shows ${String(states.get('cart'))}`,
};

test('the same seed gives the same trace, whatever the speed of the server', async ({
  frontquake,
}) => {
  test.slow();
  // Not from the seed, on purpose.
  const slowness = () => Math.random() * 15;
  // A module that failed while it ran stays that way, so the shell would try for a long time.
  const timers = { runForMs: 1000, settleForMs: 0 };
  const random = shop(RANDOM, { seed: 4, timers }, RETRYING, slowness);
  const recorded = await frontquake.run(random);
  expect(recorded.faults.some((id) => id.includes('drop'))).toBe(true);
  for (let i = 1; i < 20; i++) {
    const { comparison } = await frontquake.replay(random, recorded.trace);
    expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
  }
});

test('a failure shrinks to the one file that was lost', async ({ frontquake }) => {
  let seed = 1;
  const failing = () => shop(RANDOM, { seed, invariants: [everyAppShows] });
  while ((await frontquake.run(failing())).verdict !== 'failed') seed++;
  const { only, smallest } = await frontquake.shrink(failing());
  expect(only.faults).toHaveLength(1);
  expect(only.faults[0]).toMatch(/^files\/1:drop\//);
  expect(paths(smallest, 'file.failed')).toHaveLength(1);
});

test.describe('mistakes with files', () => {
  test('a page without apps cannot control them', async ({ frontquake }) => {
    const page: { apps?: unknown } & PageExperiment = shop([], { nodes: ['shell'] });
    delete page.apps;
    const result = await frontquake.run(page);
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toContain('The option files works only with apps');
  });

  test('code that the page never asks for is still a mistake', async ({ frontquake }) => {
    const { apps } = shop();
    const wrong = { apps: { ...apps, cart: { code: '**/basket/*.js' } } };
    const result = await frontquake.run(shop([], wrong));
    expect(result.verdict).toBe('errored');
    expect(result.problems.join()).toMatch(/Stopping cart failed: The page never asked/);
    // But not if the page could not come that far.
    const lost = await frontquake.run(shop([{ policy: lose, match: { node: 'list' } }], wrong));
    expect(lost.problems).toEqual([]);
    const pages = { ...SHOP, '/shell.js': "import('/next.js')", '/next.js': SHOP['/shell.js']! };
    const stopped = await frontquake.run(shop([], { maxSteps: 1 }, pages));
    expect(stopped.problems).toEqual(['Stopped after 1 steps']);
  });
});
