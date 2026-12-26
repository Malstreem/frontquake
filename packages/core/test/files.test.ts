import {
  type TraceEventType,
  formatHtmlReport,
  shrinkExperiment,
  type Experiment,
  formatTimeline,
  type Invariant,
  type PlannedOp,
  type RunResult,
  type FileRule,
  runExperiment,
  formatReport,
  duplicate,
  type Json,
  reorder,
  delay,
  drop,
} from '../src/index.js';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { NodeHost } from '../src/host.js';
import { type MemoryNodeContext, createMemoryHost, type MemoryApp } from '../src/testing.js';

type CreateApp = (context: MemoryNodeContext) => MemoryApp;

const op = (atMs: number, name: string, node = 'a', args: Json = null): PlannedOp => ({
  atMs,
  node,
  op: name,
  args,
});
const always = (ms: number) => delay({ minMs: ms, maxMs: ms });
const lose = drop({ probability: 1 });

const experimentOf = (
  plan: readonly PlannedOp[],
  faults: readonly FileRule[] = [],
): Experiment => ({
  name: 'files',
  seed: 1,
  nodes: ['a'],
  workload: () => plan,
  files: { faults },
  invariants: [],
});
const run = (
  app: CreateApp,
  plan: readonly PlannedOp[],
  faults: readonly FileRule[] = [],
  overrides: Partial<Experiment> = {},
  change: (host: NodeHost) => void = () => {},
) => {
  const host = createMemoryHost(app);
  change(host);
  return runExperiment({ ...experimentOf(plan, faults), ...overrides }, host);
};

const events = ({ trace }: RunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type);
const finalState = (result: RunResult, node = 'a') =>
  (
    events(result, 'state.changed')
      .filter((event) => event.node === node)
      .at(-1)!.data as { state: Json }
  ).state;

const CDN = 'https://cdn.test/cart';

/** Remembers which files arrived or failed, and when. */
const page: CreateApp = ({ loadFile, now }) => {
  const log: Json[] = [];
  return {
    operations: {
      load(name) {
        loadFile(
          `${CDN}/${String(name)}.js?v=1`,
          () => log.push([now(), name]),
          () => log.push([now(), name, 'failed']),
        );
      },
      noop: () => {},
    },
    observe: () => log,
  };
};
const load = (atMs: number, name: string, node = 'a') => op(atMs, 'load', node, name);

describe('files', () => {
  it('arrive at once without faults, each in a step of its own', async () => {
    const result = await run(page, [load(20, 'x')]);
    expect(result).toMatchObject({ verdict: 'passed', problems: [], faults: [] });
    expect(finalState(result)).toEqual([[20, 'x']]);
    const story = result.trace.events.filter(({ type }) => type.startsWith('file.'));
    const what = { file: 'a/f1', url: `${CDN}/x.js` };
    expect(story.map(({ type, data }) => [type, data])).toEqual([
      ['file.asked', { ...what, stray: false }],
      ['file.scheduled', { ...what, delayMs: 0, by: [] }],
      ['file.loaded', what],
    ]);
    // Each is caused by the one before, the first by the operation, and the state by the last.
    const all = result.trace.events;
    story.slice(1).forEach(({ cause }, i) => expect(cause).toBe(story[i]!.seq));
    expect(all[story[0]!.cause!]!.type).toBe('op.invoked');
    expect(events(result, 'state.changed').at(-1)!.cause).toBe(story[2]!.seq);
  });

  it('can overtake each other, and other steps run in the meantime', async () => {
    const result = await run(
      page,
      [load(0, 'slow'), load(10, 'fast'), op(50, 'noop')],
      [{ policy: always(100), match: { url: '**/slow.js' } }],
    );
    expect(finalState(result)).toEqual([
      [10, 'fast'],
      [100, 'slow'],
    ]);
    const order = result.trace.events
      .filter(({ type }) => ['op.invoked', 'file.loaded'].includes(type))
      .map(({ atMs }) => atMs);
    expect(order).toEqual([0, 10, 10, 50, 100]);
  });

  it('fail when they would have arrived', async () => {
    const result = await run(page, [load(5, 'x')], [{ policy: always(40) }, { policy: lose }]);
    expect(finalState(result)).toEqual([[45, 'x', 'failed']]);
    expect(result.faults).toEqual(['files/0:delay/a/0', 'files/1:drop/a/0']);
    expect(events(result, 'file.dropped')).toMatchObject([
      { atMs: 5, data: { delayMs: 40, by: ['0:delay', '1:drop'] } },
    ]);
    expect(events(result, 'file.loaded')).toEqual([]);
    expect(events(result, 'file.failed')).toMatchObject([{ atMs: 45, data: { file: 'a/f1' } }]);
  });

  it('are new to the rules when a page tries again', async () => {
    const stubborn: CreateApp = ({ loadFile, now }) => {
      let loadedAt = -1;
      const attempt = (): void => loadFile(`${CDN}/x.js`, () => void (loadedAt = now()), attempt);
      return { operations: { load: attempt }, observe: () => loadedAt };
    };
    const window = { fromMs: 0, untilMs: 25 };
    const rules = [{ policy: always(10) }, { policy: lose, window }];
    const result = await run(stubborn, [op(0, 'load')], rules);
    expect(result.verdict).toBe('passed');
    expect(finalState(result)).toBe(40);
    expect(result.faults.filter((id) => id.includes('drop'))).toEqual([
      'files/1:drop/a/0',
      'files/1:drop/a/1',
      'files/1:drop/a/2',
    ]);
  });

  it.each([
    ['throws while it runs', [], 'Error: broken'],
    [
      'fails and nothing handles that',
      [{ policy: lose }],
      'Error: Nothing handles the failed file',
    ],
  ])('make an application error if one %s', async (_name, rules, error) => {
    const careless: CreateApp = ({ loadFile }) => ({
      operations: {
        load: () =>
          loadFile(CDN, () => {
            throw new Error('broken');
          }),
      },
      observe: () => null,
    });
    const result = await run(careless, [op(0, 'load')], rules);
    expect(events(result, 'node.error')).toMatchObject([{ node: 'a', data: { error } }]);
  });

  it('match rules by app and by URL without the query', async () => {
    const nodes = ['a', 'b'];
    const plan = [load(0, 'x'), load(0, 'y'), load(0, 'x', 'b')];
    const lost = async (match: FileRule['match']) =>
      events(
        await run(page, plan, [{ policy: lose, ...(match && { match }) }], { nodes }),
        'file.dropped',
      )
        .map(({ data }) => (data as { file: string }).file)
        .sort();
    expect(await lost(undefined)).toEqual(['a/f1', 'a/f2', 'b/f1']);
    expect(await lost({ node: 'a' })).toEqual(['a/f1', 'a/f2']);
    expect(await lost({ url: '**/x.js' })).toEqual(['a/f1', 'b/f1']);
    expect(await lost({ node: 'b', url: /x\.js$/ })).toEqual(['b/f1']);
    expect(await lost({ url: '**/x.js?v=1' })).toEqual([]);
  });

  it('are not touched by rules for messages and requests', async () => {
    const result = await run(page, [load(0, 'x')], [], {
      faults: [{ policy: lose }],
      network: { faults: [{ policy: lose }] },
    });
    expect(finalState(result)).toEqual([[0, 'x']]);
  });

  it('hold up the end of the run, and arrive without faults while it settles', async () => {
    const lazy: CreateApp = ({ loadFile, now }) => {
      let loadedAt = -1;
      return {
        operations: { sync: () => loadFile(CDN, () => void (loadedAt = now())) },
        observe: () => loadedAt,
      };
    };
    const late = await run(page, [load(0, 'x')], [{ policy: always(60_000) }]);
    expect(finalState(late)).toEqual([[60_000, 'x']]);
    const settle = { op: 'sync', rounds: 1 };
    const result = await run(lazy, [], [{ policy: lose }], { settle });
    expect(finalState(result)).toBe(0);
    expect(result.faults).toEqual([]);
  });

  it('let timers fire while they are on their way, but not after that', async () => {
    const ticking: CreateApp = ({ loadFile, setTimer, now }) => {
      const log: Json[] = [];
      const load = () => {
        loadFile(CDN, () => log.push([now(), 'file']));
        for (const ms of [50, 500]) setTimer(() => log.push([now(), 'timer']), ms);
      };
      return { operations: { load }, observe: () => log };
    };
    const timers = { runForMs: 0, settleForMs: 0 };
    const result = await run(ticking, [op(0, 'load')], [{ policy: always(100) }], { timers });
    expect(finalState(result)).toEqual([
      [50, 'timer'],
      [100, 'file'],
    ]);
  });

  it('are forgotten when their tab goes away', async () => {
    const rules = [{ policy: always(100) }];
    const plan = [load(0, 'x'), op(50, 'reload'), load(60, 'y')];
    const result = await run(page, plan, rules);
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(finalState(result)).toEqual([[160, 'y']]);
    expect(events(result, 'file.asked').map(({ data }) => (data as { file: string }).file)).toEqual(
      ['a/f1', 'a/2.f1'],
    );
    expect(events(result, 'file.loaded')).toHaveLength(1);
  });

  it('asked for outside a step make the run inconclusive', async () => {
    const wild: CreateApp = ({ loadFile, defer }) => ({
      operations: { load: () => defer(() => loadFile(CDN, () => {})) },
      observe: () => null,
    });
    const result = await run(wild, [op(0, 'load')]);
    expect(result.verdict).toBe('inconclusive');
    expect(events(result, 'file.asked')).toMatchObject([{ data: { stray: true } }]);
    expect(events(result, 'file.loaded')).toHaveLength(1);
  });

  it('load within the step that asks for them without the option', async () => {
    const nested: CreateApp = ({ loadFile }) => {
      const loaded: string[] = [];
      return {
        operations: {
          load: () =>
            loadFile('one.js', () => {
              loaded.push('one');
              loadFile('two.js', () => loaded.push('two'));
            }),
        },
        observe: () => loaded,
      };
    };
    const without = { ...experimentOf([op(0, 'load')]) };
    delete without.files;
    const result = await runExperiment(without, createMemoryHost(nested));
    expect(result.trace.events.some(({ type }) => type.startsWith('file.'))).toBe(false);
    expect(events(result, 'state.changed').map(({ data }) => data)).toEqual([
      { state: [] },
      { state: ['one', 'two'] },
    ]);
  });
});

describe('reports about files', () => {
  it('say who asked, how late a file was and why it failed', async () => {
    const result = await run(
      page,
      [load(0, 'x'), load(200, 'y')],
      [{ policy: always(30) }, { policy: lose, match: { url: '**/y.js' } }],
      { invariants: [{ name: 'broken', when: 'final', check: () => 'on purpose' }] },
    );
    const story = formatTimeline(result.trace);
    expect(story).toContain('asks for /cart/x.js (a/f1)');
    expect(story).toContain('loads /cart/x.js (a/f1), 30ms late (0:delay)');
    expect(story).toContain('cannot load /cart/y.js (a/f2): it was lost (0:delay, 1:drop)');
    expect(formatReport(result)).toContain(', 2 files (1 lost)');
    // Only the lost file is drawn, since one that arrives stays in the lane of its app.
    const failed = events(result, 'file.failed')[0]!.seq;
    const arrows = formatHtmlReport(result).match(/<path class="arrow [^>]*/g);
    expect(arrows).toEqual([expect.stringContaining(`arrow lost" data-to="${failed}"`)]);
  });
});

describe('experiments with files', () => {
  it.each([
    ['a duplicate', { policy: duplicate({ probability: 0 }) }, /cannot be duplicated/],
    ['an unknown app', { policy: lose, match: { node: 'x' } }, /unknown node x/],
    ['an empty window', { policy: lose, window: { fromMs: 5, untilMs: 5 } }, /window must end/],
  ])('are refused with %s', async (_name, rule, problem) => {
    const result = await run(page, [], [rule as FileRule]);
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toMatch(problem);
  });

  it('are refused if a policy of the test makes a second copy', async () => {
    const twice = {
      ...always(0),
      apply: () => ({ deliveries: [{ delayMs: 0 }, { delayMs: 1 }], mayOvertake: false }),
    };
    const result = await run(page, [load(0, 'x')], [{ policy: twice }]);
    expect(result.problems[0]).toMatch(/cannot be duplicated/);
  });

  it('are in the trace with their rules', async () => {
    const rules = [{ policy: lose, match: { url: /x\.js$/ } }];
    const { trace } = await run(page, [], rules);
    expect(trace.header.config).toMatchObject({
      files: { faults: [{ kind: 'drop', params: { probability: 1 }, match: { url: 'x\\.js$' } }] },
    });
  });

  it('end as errored if the host reuses an id', async () => {
    const result = await run(page, [load(0, 'x'), load(10, 'y')], [], {}, (host) => {
      const { invoke } = host;
      host.invoke = async (...args) => {
        const { effects, outcome } = await invoke(...args);
        return {
          outcome,
          effects: effects.map((action) =>
            action.type === 'file' ? { ...action, file: { ...action.file, id: 'a/f1' } } : action,
          ),
        };
      };
    });
    expect(result).toMatchObject({ verdict: 'errored', problems: ['File reused: a/f1'] });
  });
});

/**
 * A page made of three apps, each with a main file and a part that it needs. In the broken
 * version, a page that could not load something stays that way.
 */
const shell =
  (retries: boolean): CreateApp =>
  ({ loadFile, node, setTimer }) => {
    const loaded: string[] = [];
    const get = (name: string, then: () => void): void =>
      loadFile(`${CDN}/${node}/${name}.js`, then, () => {
        if (retries) setTimer(() => get(name, then), 100);
      });
    const show = () => get('main', () => get('part', () => loaded.push('app')));
    return { operations: { show }, observe: () => loaded.length };
  };
const everyAppShows: Invariant = {
  name: 'everyAppShows',
  when: 'final',
  check({ states, operations }) {
    const missing = [...states].filter(
      ([node, count]) => count !== operations.filter((one) => one.node === node).length,
    );
    return missing.length === 0 ? null : `missing in ${missing.map(([node]) => node).join(', ')}`;
  },
};
const NODES = ['a', 'b', 'c'];
const randomRun = (seed: number): Experiment => ({
  name: 'shell',
  seed,
  nodes: NODES,
  workload: (rng, nodes) =>
    Array.from({ length: 5 }, () => op(rng.int(0, 1000), 'show', nodes[rng.int(0, 2)])),
  files: {
    faults: [
      { policy: delay({ minMs: 0, maxMs: 500 }) },
      { policy: reorder({ probability: 0.3, maxDelayMs: 200 }) },
      { policy: drop({ probability: 0.2 }) },
    ],
  },
  // Enough for every new attempt.
  timers: { runForMs: 60_000 },
  invariants: [everyAppShows],
});
const runShell = (retries: boolean) => (experiment: Experiment) =>
  runExperiment(experiment, createMemoryHost(shell(retries)));

describe('for any seed', () => {
  const seeds = fc.integer({ min: 0, max: 1_000_000 });

  it('every file arrives or fails exactly once, at the time that was decided', async () => {
    await fc.assert(
      fc.asyncProperty(seeds, async (seed) => {
        const result = await runShell(true)(randomRun(seed));
        expect(result.verdict, formatReport(result)).toBe('passed');
        const { events: all } = result.trace;
        const ends = [...events(result, 'file.loaded'), ...events(result, 'file.failed')];
        expect(ends).toHaveLength(events(result, 'file.asked').length);
        expect(new Set(ends.map(({ data }) => (data as { file: string }).file)).size).toBe(
          ends.length,
        );
        for (const end of ends) {
          const decided = all[end.cause!]!;
          expect(decided.type).toBe(end.type === 'file.loaded' ? 'file.scheduled' : 'file.dropped');
          expect(end.atMs).toBe(decided.atMs + (decided.data as { delayMs: number }).delayMs);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('a run repeats, and only an app that never tries again stays broken', async () => {
    let failures = 0;
    await fc.assert(
      fc.asyncProperty(seeds, async (seed) => {
        const first = await runShell(false)(randomRun(seed));
        const second = await runShell(false)(randomRun(seed));
        expect(second.trace.hash).toBe(first.trace.hash);
        const lost = events(first, 'file.failed').length > 0;
        expect(first.verdict).toBe(lost ? 'failed' : 'passed');
        if (lost) failures++;
      }),
      { numRuns: 200 },
    );
    expect(failures).toBeGreaterThan(20);
  });

  it('a failure shrinks to one app and one lost file', async () => {
    let found = 0;
    for (let seed = 1; seed <= 40 && found < 10; seed++) {
      const experiment = randomRun(seed);
      if ((await runShell(false)(experiment)).verdict !== 'failed') continue;
      found++;
      const { only, smallest } = await shrinkExperiment(experiment, runShell(false));
      expect(only.faults).toHaveLength(1);
      const [, rule, node, index] = only.faults[0]!.split('/');
      expect(rule).toBe('2:drop');
      // Each operation asks for two files, so the lost one needs this many of them.
      expect(only.operations).toHaveLength(Math.floor(Number(index) / 2) + 1);
      expect(new Set(only.operations.map((one) => one.node))).toEqual(new Set([node]));
      const again = await runShell(false)({ ...experiment, only });
      expect(again.trace.hash).toBe(smallest.trace.hash);
    }
    expect(found).toBe(10);
  });
});
