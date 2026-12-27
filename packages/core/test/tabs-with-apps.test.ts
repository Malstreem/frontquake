import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type TraceEventType,
  formatHtmlReport,
  shrinkExperiment,
  type Experiment,
  type FaultRule,
  type Invariant,
  type PlannedOp,
  type RunResult,
  runExperiment,
  formatReport,
  converged,
  duplicate,
  type Json,
  isolate,
  delay,
  drop,
} from '../src/index.js';
import { type MemoryNodeContext, createMemoryHost, type MemoryApp } from '../src/testing.js';

const TABS = ['ann', 'ben'];
const APPS = ['shell', 'list', 'cart'];

const op = (atMs: number, node: string, name: string): PlannedOp => ({ atMs, node, op: name });

/** A shop: the list tells the cart of its own tab, and the carts tell each other. */
const shop =
  ({ asks = true } = {}) =>
  (context: MemoryNodeContext): MemoryApp => {
    const { app, emit, listen, open, request, setTimer, storage, session, loadFile } = context;
    if (app === 'list') return { operations: { add: () => emit('add') }, observe: () => null };
    if (app === 'shell') {
      const visits = (Number(session.get('visits')) || 0) + 1;
      session.set('visits', visits);
      const say = open('page', () => {});
      const operations = { say: () => say.post('hi'), more: () => loadFile('/more.js', () => {}) };
      return { operations, observe: () => visits, leave: () => say.post('bye') };
    }
    let count = 0;
    let heard = 0;
    open('page', () => void heard++);
    const others = open('cart', (message) => {
      if (message !== 'hello') count = Math.max(count, message as number);
      else if (count > 0) others.post(count);
    });
    if (asks) others.post('hello');
    listen('add', () => {
      others.post(++count);
      setTimer(
        () =>
          request(
            { url: '/save', method: 'POST' },
            () => {},
            () => {},
          ),
        20,
      );
    });
    return {
      operations: {
        fetch: () =>
          loadFile(
            '/cart.js',
            () => {},
            () => {},
          ),
      },
      observe: () => ({ count, heard, session: session.get('visits') ?? null }),
      leave() {
        storage.set('left', (Number(storage.get('left')) || 0) + 1);
        request({ url: '/bye', keepalive: true }, () => {});
      },
    };
  };

const experiment = (
  plan: readonly PlannedOp[],
  overrides: Partial<Experiment> = {},
): Experiment => ({
  name: 'shop',
  seed: 1,
  tabs: TABS,
  nodes: APPS,
  workload: () => plan,
  invariants: [],
  ...overrides,
});
const run = (
  plan: readonly PlannedOp[],
  overrides: Partial<Experiment> = {},
  createApp = shop(),
): Promise<RunResult> =>
  runExperiment(
    experiment(plan, overrides),
    createMemoryHost(createApp, { sharedPage: true, server: () => ({ status: 200 }) }),
  );

const events = ({ trace }: RunResult, type: TraceEventType, node?: string) =>
  trace.events.filter((event) => event.type === type && (!node || event.node === node));
const nodesOf = (result: RunResult, type: TraceEventType) =>
  events(result, type).map(({ node }) => node);
const lastState = (result: RunResult, node: string) =>
  (events(result, 'state.changed', node).at(-1)?.data as { state: Json } | undefined)?.state;
const outcomes = (result: RunResult) =>
  events(result, 'op.completed').map(
    ({ data }) => (data as { outcome: { status: string; reason?: string } }).outcome,
  );
const failed = (reason: string) => ({ status: 'failed', reason });
const always: FaultRule['policy'] = drop({ probability: 1 });

describe('several tabs with several apps', () => {
  it('open one after the other, and name each app with its tab', async () => {
    const result = await run([op(0, 'ann/list', 'add')]);
    expect(result.verdict).toBe('passed');
    expect(nodesOf(result, 'node.registered')).toEqual([
      'ann/shell',
      'ann/list',
      'ann/cart',
      'ben/shell',
      'ben/list',
      'ben/cart',
    ]);
    expect(result.trace.header.config).toMatchObject({ tabs: TABS });
    expect(formatReport(result)).toContain('6 nodes');
  });

  it('share events within a tab, and messages between tabs', async () => {
    const result = await run([op(0, 'ann/list', 'add')]);
    expect(nodesOf(result, 'event.received')).toEqual(['ann/cart']);
    expect(lastState(result, 'ben/cart')).toMatchObject({ count: 1 });
    expect(nodesOf(result, 'request.sent')).toEqual(['ann/cart']);
  });

  it('give the workload the full names', async () => {
    let names: readonly string[] = [];
    await run([], { workload: (_, nodes) => ((names = nodes), []) });
    expect(names).toContain('ben/cart');
    expect(names).toHaveLength(6);
  });

  it.each<[Partial<Experiment>, RegExp]>([
    [{ tabs: [] }, /at least one tab/],
    [{ tabs: ['ann', 'ann'] }, /must be unique/],
    [{ tabs: ['a/b'] }, /a\/b cannot contain a slash/],
    [{ nodes: ['a/b'] }, /a\/b cannot contain a slash/],
    [{ tabs: ['cart'] }, /cart is the name of a tab and of an app/],
    [{ workload: () => [op(0, 'ann/cart', 'close')] }, /close needs the name of a tab/],
    [{ workload: () => [op(0, 'cart', 'close')] }, /close needs the name of a tab/],
    [{ workload: () => [op(0, 'ann', 'add')] }, /needs an app in a tab, such as ann\/shell/],
    [{ workload: () => [op(0, 'cart', 'add')] }, /needs an app in a tab/],
    [{ workload: () => [op(0, 'ann/crat', 'add')] }, /unknown node ann\/crat/],
    [{ faults: [{ policy: always, match: { from: 'bob' } }] }, /unknown node bob/],
  ])('refuse %o', async (overrides, message) => {
    const result = await run([], overrides);
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toMatch(message);
  });

  it('need a host that keeps the apps of a tab on one page', async () => {
    const host = createMemoryHost(shop());
    const result = await runExperiment(experiment([op(0, 'ann', 'close')]), host);
    expect(result.problems[0]).toMatch(/does not keep the apps of ann on one page/);
  });
});

describe('names in fault rules', () => {
  it.each<[string, NonNullable<FaultRule['match']>, string[]]>([
    ['one app', { to: 'ann/cart' }, ['ann/cart']],
    ['an app in every tab', { to: 'cart' }, ['ann/cart', 'ben/cart']],
    ['a tab that receives', { to: 'ben' }, ['ben/cart', 'ben/shell']],
    ['a tab that sends', { from: 'ann' }, ['ben/cart', 'ben/shell']],
    ['a tab whose apps talk to each other', { from: 'ann', to: 'ann/cart' }, []],
    ['a tab and an app', { from: 'ann', to: 'cart' }, ['ben/cart']],
  ])('can mean %s', async (_, match, lost) => {
    const result = await run([op(0, 'ann/shell', 'say')], { faults: [{ policy: always, match }] });
    expect(new Set(nodesOf(result, 'message.dropped'))).toEqual(new Set(lost));
  });

  it('cut a tab off without parting its apps', async () => {
    const result = await run([op(0, 'ann/shell', 'say')], { faults: isolate('ann') });
    expect(lastState(result, 'ann/cart')).toMatchObject({ heard: 1 });
    expect(lastState(result, 'ben/cart')).toMatchObject({ heard: 0 });
  });

  it.each([
    ['ann/cart', ['ann/cart']],
    ['ben', ['ben/cart']],
    ['cart', ['ann/cart', 'ben/cart']],
    ['list', []],
  ])('work for requests and files too: %s', async (node, lost) => {
    const faults = [{ policy: always, match: { node } }];
    const plan = TABS.flatMap((tab) => [
      op(0, `${tab}/list`, 'add'),
      op(0, `${tab}/cart`, 'fetch'),
    ]);
    const result = await run(plan, { network: { faults }, files: { faults } });
    expect(nodesOf(result, 'request.dropped')).toEqual(lost);
    expect(nodesOf(result, 'file.dropped')).toEqual(lost);
  });
});

describe('a tab with several apps that goes away', () => {
  it.each(['close', 'crash', 'reload'])('takes all of them with it: %s', async (how) => {
    const result = await run([op(0, 'ann/list', 'add'), op(10, 'ann', how)]);
    expect(result.verdict).toBe('passed');
    expect(nodesOf(result, 'node.closed')).toEqual(['ann/shell', 'ann/list', 'ann/cart']);
    const comesBack = how === 'reload' ? ['ann/shell', 'ann/list', 'ann/cart'] : [];
    expect(nodesOf(result, 'node.opened')).toEqual(comesBack);
    expect(events(result, 'timer.fired')).toEqual([]);
    // Each app is told, unless the tab crashes.
    const isTold = how !== 'crash';
    expect(events(result, 'request.handled')).toHaveLength(isTold ? 1 : 0);
    expect(events(result, 'request.scheduled')).toEqual([]);
    const byes = events(result, 'message.sent', 'ann/shell');
    expect(byes).toHaveLength(isTold ? 1 : 0);
    expect(lastState(result, 'ben/cart')).toMatchObject({ count: 1, heard: isTold ? 1 : 0 });
  });

  it('keeps session data for all its apps, but only if it reloads', async () => {
    const reloaded = await run([op(0, 'ann', 'reload')]);
    expect(lastState(reloaded, 'ann/cart')).toMatchObject({ session: 2 });
    expect(lastState(reloaded, 'ben/cart')).toMatchObject({ session: 1 });
    const crashed = await run([op(0, 'ann', 'crash'), op(1, 'ann', 'open')]);
    expect(lastState(crashed, 'ann/cart')).toMatchObject({ session: 1 });
  });

  it('tells every app, even if one of them throws', async () => {
    const left: string[] = [];
    const result = await run([op(0, 'ann', 'close')], {}, ({ app }) => ({
      operations: {},
      observe: () => null,
      leave() {
        left.push(app);
        throw new Error(`no ${app}`);
      },
    }));
    expect(left).toEqual(APPS);
    expect(nodesOf(result, 'node.error')).toEqual(['ann/shell', 'ann/list', 'ann/cart']);
  });

  it('fails what is done to it, or opens it twice', async () => {
    const plan = [
      op(0, 'ann', 'open'),
      op(1, 'ann/list', 'add'),
      op(2, 'ann', 'open'),
      op(3, 'ann', 'close'),
      op(4, 'ann', 'crash'),
      op(5, 'ann/cart', 'load'),
    ];
    expect(outcomes(await run(plan))).toEqual([
      { status: 'ok' },
      { status: 'ok' },
      failed('ann is already open'),
      { status: 'ok' },
      failed('ann is closed'),
      failed('ann/cart is closed'),
    ]);
  });

  it('is settled as a tab if the operation is one of a tab', async () => {
    const plan = [op(0, 'ben', 'close')];
    const result = await run(plan, { settle: { op: 'reload', rounds: 2 } });
    expect(result.verdict).toBe('passed');
    expect(nodesOf(result, 'op.invoked')).toEqual(['ben', 'ann', 'ann']);
  });

  it('is drawn at its first app', async () => {
    const result = await run([op(0, 'ann', 'open'), op(1, 'ann', 'open')]);
    expect(formatReport({ ...result, verdict: 'failed' })).toContain('fails to open');
    expect(formatHtmlReport(result)).not.toMatch(/(cx="|[ML])-/);
  });
});

describe('loading an app in one of several tabs', () => {
  it('waits for the workload, also in a tab that opens later', async () => {
    const plan = [op(10, 'ben', 'open'), op(50, 'ben/cart', 'load'), op(60, 'ben/cart', 'load')];
    const result = await run(plan);
    const cart = events(result, 'state.changed', 'ben/cart');
    expect(cart.map(({ atMs }) => atMs)).toEqual([10, 50]);
    expect(cart[0]!.data).toEqual({ state: null });
    expect(outcomes(result)[2]).toEqual(failed('ben/cart is already loaded'));
  });

  it('happens by itself once the tab comes back', async () => {
    const result = await run([op(10, 'ann/cart', 'load'), op(20, 'ann', 'reload')]);
    const states = events(result, 'state.changed', 'ann/cart').map(({ atMs }) => atMs);
    expect(states).toEqual([0, 10, 20]);
    expect(lastState(result, 'ann/cart')).toMatchObject({ count: 0 });
  });
});

describe('an event that nobody heard', () => {
  it('names a late listener in the same tab only', async () => {
    const plan = [op(0, 'ann/list', 'add'), op(5, 'ben/cart', 'load'), op(9, 'ann/cart', 'load')];
    const { unheardEvents } = await run(plan);
    expect(unheardEvents).toMatchObject([
      { node: 'ann/list', nextListener: { node: 'ann/cart', atMs: 9 } },
    ]);
  });

  it('names nobody if the tab was reloaded in between', async () => {
    const plan = [op(0, 'ann/list', 'add'), op(5, 'ann', 'reload'), op(9, 'ann/cart', 'load')];
    const { unheardEvents } = await run(plan);
    expect(unheardEvents).toMatchObject([{ node: 'ann/list', nextListener: null }]);
  });
});

describe('converged for one app', () => {
  const lose = { faults: [{ policy: always, match: { to: 'ben' } }] };
  const plan = [op(0, 'ann/list', 'add')];
  const count = (state: Json) => (state as { count: number }).count;

  it('compares it between tabs and ignores the others', async () => {
    const invariants = [converged({ app: 'cart', select: count })];
    expect((await run(plan, { invariants })).verdict).toBe('passed');
    const { verdict, violations } = await run(plan, { invariants, ...lose });
    expect(verdict).toBe('failed');
    expect(violations[0]!.message).toBe('nodes disagree: ann/cart=1 ben/cart=0');
  });

  it('refuses an app that does not exist', async () => {
    const result = await run(plan, { invariants: [converged({ app: 'crat' })] });
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toMatch(/compares the app crat, but no tab has it/);
  });

  it('still takes a function, or nothing', async () => {
    expect((await run(plan, { invariants: [converged(() => 1)] })).verdict).toBe('passed');
    expect((await run(plan, { invariants: [converged()] })).verdict).toBe('failed');
  });
});

describe('any mix of operations, faults and restarts', () => {
  const ms = fc.integer({ min: 0, max: 300 });
  const tab = fc.constantFrom(...TABS, 'eve');
  const operation = fc.oneof(
    fc.tuple(ms, tab, fc.constantFrom('close', 'crash', 'reload', 'open')),
    fc.tuple(ms, tab, fc.constantFrom('list add', 'shell say', 'shell more', 'cart fetch')),
    fc.tuple(ms, tab, fc.constantFrom('list load', 'cart load')),
  );
  const plans = fc.array(
    operation.map(([atMs, on, what]) => {
      const [first, second] = what.split(' ');
      return second ? op(atMs, `${on}/${first}`, second) : op(atMs, on, what);
    }),
    { maxLength: 25 },
  );
  const name = fc.constantFrom('ann', 'cart', 'ben/shell', undefined);
  const policy = fc.oneof(
    ms.map((maxMs) => delay({ minMs: 0, maxMs })),
    fc.constantFrom(drop({ probability: 0.3 }), duplicate({ probability: 0.3 })),
  );
  const faults: fc.Arbitrary<FaultRule[]> = fc.array(
    fc.tuple(policy, name, name).map(([rule, from, to]) => ({
      policy: rule,
      match: { ...(from && { from }), ...(to && { to }) },
    })),
    { maxLength: 3 },
  );
  const slow = { faults: [{ policy: delay({ minMs: 0, maxMs: 200 }), match: { node: 'cart' } }] };

  it('repeats, accounts for all that is sent, and never reaches a closed tab', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer(), plans, faults, async (seed, plan, rules) => {
        const tabs = [...TABS, 'eve'];
        const part = { seed, tabs, faults: rules, network: slow, files: slow };
        const host = createMemoryHost(shop(), {
          sharedPage: true,
          server: () => ({ status: 200 }),
        });
        const result = await runExperiment(experiment(plan, part), host);
        expect(result.problems).toEqual([]);
        expect(result.verdict).toBe('passed');
        expect(host.heldCount).toBe(0);
        expect((await run(plan, part)).trace.hash).toBe(result.trace.hash);

        const count = (type: TraceEventType) => events(result, type).length;
        expect(count('message.received') + count('message.undeliverable')).toBe(
          count('message.scheduled'),
        );
        const open = new Set<string>();
        const apart: TraceEventType[] = [
          'request.handled',
          'request.dropped',
          'request.scheduled',
          'message.scheduled',
          'message.dropped',
          'message.duplicated',
          'message.undeliverable',
          'node.closed',
          'node.stopped',
        ];
        for (const { type, node } of result.trace.events) {
          if (type === 'node.registered' || type === 'node.opened') open.add(node!);
          else if (type === 'node.closed') open.delete(node!);
          else if (node && !type.startsWith('op.') && !apart.includes(type)) {
            expect(open).toContain(node);
          }
        }
        // Apps of one tab come and go together.
        for (const each of tabs) {
          expect([0, APPS.length]).toContain(
            [...open].filter((node) => node.startsWith(`${each}/`)).length,
          );
        }
      }),
      { numRuns: 400 },
    );
    // Under a second here, but CI needs almost ten times as long.
  }, 30_000);
});

describe('a cart that loads late in a second tab', () => {
  const cartsAgree: Invariant = converged({
    app: 'cart',
    select: (state) => (state as { count: number } | null)?.count ?? null,
  });
  const late = (seed: number): Experiment =>
    experiment([], {
      seed,
      invariants: [cartsAgree],
      faults: [{ policy: delay({ minMs: 0, maxMs: 100 }) }],
      workload: (rng) => [
        op(rng.int(0, 1000), 'ben', 'open'),
        op(rng.int(0, 1000), 'ann/list', 'add'),
        op(rng.int(0, 1000), 'ann/shell', 'say'),
        op(rng.int(0, 1000), 'ben/shell', 'say'),
      ],
    });
  const execute = (asks: boolean) => (what: Experiment) =>
    runExperiment(what, createMemoryHost(shop({ asks }), { sharedPage: true }));

  it('shows an old number unless it asks, and the failure shrinks', async () => {
    const seeds = Array.from({ length: 60 }, (_, seed) => seed);
    let failures = 0;
    for (const seed of seeds) {
      expect((await execute(true)(late(seed))).verdict).toBe('passed');
      const { verdict } = await execute(false)(late(seed));
      if (verdict !== 'failed') continue;
      failures++;
      const { only } = await shrinkExperiment(late(seed), execute(false));
      expect(only.faults).toEqual([]);
      expect(only.operations.map(({ node, op: what }) => `${node} ${what}`).sort()).toEqual([
        'ann/list add',
        'ben open',
      ]);
    }
    expect(failures).toBeGreaterThan(10);
    expect(failures).toBeLessThan(seeds.length);
  });
});
