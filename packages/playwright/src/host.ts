import type { Experiment, UrlPattern, OpOutcome, NodeId, Json } from '@frontquake/core';
import {
  requireNoTabOperations,
  type StartOptions,
  type NodeEffects,
  type EndpointId,
  type NodeHost,
  patternSource,
  splitNode,
} from '@frontquake/core/host';
import {
  type RuntimeConfig,
  type NodeRuntime,
  PROTOCOL_VERSION,
  type RequestId,
  RUNTIME_GLOBAL,
  type TimerId,
  type FileId,
  BOOT_STEP,
} from '@frontquake/core/protocol';
import type { BrowserContext, Disposable, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { describeEvents, type PageApps, describeApps, type PageApp, Loader } from './loader.js';

export interface PageHostOptions {
  /**
   * Page to open for each node. Relative URLs use the context's `baseURL`. With `apps` there is
   * one page for all nodes, and a function receives the first of them. With `tabs`, it receives
   * the tab.
   */
  readonly url: string | ((node: NodeId) => string);
  /**
   * Makes every node an app on one shared page, or on the page of each of the `tabs`. The built-in
   * operation `load` decides when an app loads. Apps that the workload does not load come when
   * their page opens, in the order of `nodes`.
   */
  readonly apps?: PageApps;
  /**
   * Types of the events between apps to record, such as `cart:*`. Default: none. They are
   * recorded, but the browser delivers them as always.
   */
  readonly events?: readonly string[];
  /**
   * What the experiment can do on a page, by name, besides the built-in `close`, `crash`,
   * `reload` and `open`. A thrown error is recorded as a failed
   * operation, and a Playwright timeout as one that may or may not have taken effect.
   *
   * Timers do not fire and requests are not answered during an operation, so it should act and
   * not wait for a delayed result.
   * With `apps`, scripts that it makes the page ask for load right after it. With `tabs`, it
   * receives the name of the app without its tab.
   */
  readonly operations: Readonly<
    Record<string, (page: Page, args: Json, node: NodeId) => Promise<unknown>>
  >;
  /**
   * Reads the state that invariants see. Must return plain JSON. An app that has not loaded yet
   * is not asked, its state is null. With `tabs`, it receives the name of the app without its tab.
   */
  readonly observe: (page: Page, node: NodeId) => Promise<Json>;
  /**
   * Reads what the server knows, so that invariants can compare it with the tabs. Called after
   * every step. Must return plain JSON.
   */
  readonly observeServer?: () => Json | Promise<Json>;
  /**
   * Waits until a freshly loaded page can be used. Default: the `load` event is enough.
   * Timers do not fire yet and requests are not answered, so it must not wait for anything that
   * needs either. With `apps`, each app has a `ready` of its own instead.
   */
  readonly ready?: (page: Page) => Promise<unknown>;
  readonly network?: {
    /**
     * Requests to leave alone, by URL without query, for example a long poll. The app gets their
     * answers whenever the browser delivers them, so what it does then may be a stray.
     */
    readonly uncontrolled?: readonly UrlPattern[];
  };
  /**
   * What the pages' clock shows when the run starts. The same in every run, so that replays
   * match. Default `2025-01-01T00:00:00Z`.
   */
  readonly startDate?: string | Date;
  /** Real-time limit for each action on a page. Default 10,000. */
  readonly timeoutMs?: number;
  /** Real time to wait for late activity before a run counts as quiet. Default 50. */
  readonly quietMs?: number;
}

interface PageNode {
  readonly page: Page;
  /** Installs the runtime whenever the page loads, with the settings of its current life. */
  readonly script: Disposable;
  /** Only on a page of apps. */
  readonly loader?: Loader;
  /** Empty for the only page of a run without `tabs`. */
  readonly tab: string;
  /** Apps that the coordinator has started. */
  readonly started: Set<NodeId>;
  /** Apps whose code may load, whether or not the page has asked for it. */
  readonly allowed: Set<NodeId>;
  /** Apps that can be used. */
  readonly loaded: Set<NodeId>;
  step: number;
  /** Set until a page that is reloaded comes back. */
  hasLeft: boolean;
}

/** Time for Playwright's own timeout to fire first, since its errors say more. */
const TIMEOUT_MARGIN_MS = 1000;
/** How it shows that a page is not the one that was opened. The first is what Playwright says. */
const LEFT = /Execution context was destroyed|Did the page navigate|The page has no runtime/;
const LEFT_MESSAGE =
  'The page loaded again or went to another one by itself, which a run cannot follow. ' +
  'To reload or close it on purpose, use the built-in operations';
const DEFAULT_START_DATE = '2025-01-01T00:00:00Z';

const runtimeScript = readFileSync(
  createRequire(import.meta.url).resolve('@frontquake/browser/inject'),
  'utf8',
);
let runs = 0;

const FILES_NEED_APPS =
  'The option files works only with apps. For a page with one app, use apps: { name: {} }';

const TABS_NEED_APPS =
  'The option tabs works only with apps. For tabs with one app each, name the tabs in nodes';
const TABS_NEED_OWNER = 'With tabs, one app must go without code. It owns what no other app does';

/** Loads an app on a shared page. */
const LOAD = 'load';

/**
 * Runs each node as a page of its own, all in one browser context, or as an app on a page that it
 * shares. Use a host for one run.
 */
export function createPageHost(
  context: BrowserContext,
  options: PageHostOptions & Pick<Experiment, 'tabs'>,
): NodeHost {
  const { url, tabs, apps, events, operations, observe, observeServer, ready, network } = options;
  const { timeoutMs = 10_000, quietMs = 50 } = options;
  const appConfigs = apps && describeApps(apps);
  if (apps && ready) throw new Error('With apps, give each app its own ready');
  if (apps && LOAD in operations) throw new Error('With apps, the operation load is built in');
  if (tabs && !apps) throw new Error(TABS_NEED_APPS);
  if (tabs && appConfigs!.every(({ code }) => code !== undefined)) throw new Error(TABS_NEED_OWNER);
  requireNoTabOperations(Object.keys(operations));
  const startDate = new Date(options.startDate ?? DEFAULT_START_DATE);
  if (Number.isNaN(startDate.getTime())) {
    throw new RangeError(`startDate is not a date: ${String(options.startDate)}`);
  }
  /** Open pages, by tab. */
  const pages = new Map<string, PageNode>();
  /** Every life of every page of apps. */
  const lives: PageNode[] = [];
  const runId = `run${++runs}`;
  const browser = context.browser();

  const limit = <T>(work: Promise<T>, what: string): Promise<T> => {
    const abort = new AbortController();
    const expired = sleep(timeoutMs + TIMEOUT_MARGIN_MS, null, { signal: abort.signal }).then(
      () => {
        throw new Error(`${what} did not finish within ${timeoutMs + TIMEOUT_MARGIN_MS} ms`);
      },
    );
    return Promise.race([work, expired])
      .catch((error: unknown) => {
        throw LEFT.test(String(error)) ? new Error(`${LEFT_MESSAGE} (${what})`) : error;
      })
      .finally(() => {
        abort.abort();
        expired.catch(() => {});
      });
  };

  const command = <K extends Exclude<keyof NodeRuntime, 'version'>>(
    { page }: PageNode,
    name: K,
    ...args: Parameters<NodeRuntime[K]>
  ): Promise<Awaited<ReturnType<NodeRuntime[K]>>> =>
    limit(
      page.evaluate(
        ([global, method, values]) => {
          const runtime = (globalThis as unknown as Record<string, NodeRuntime>)[global];
          if (!runtime) throw new Error('The page has no runtime');
          return (runtime[method] as (...values: unknown[]) => never)(...values);
        },
        [RUNTIME_GLOBAL, name, args as unknown[]] as const,
      ),
      `${name} on ${page.url()}`,
    );

  /** The page of a node. Without `tabs`, all apps are on the same one, also an unknown app. */
  const tabOf = (node: NodeId): string => (tabs ? splitNode(node).tab : apps ? '' : node);
  /** What the test calls it. */
  const nameOf = (node: NodeId): string => (tabs ? splitNode(node).app : node);
  const nodeIn = (tab: string, app: string): NodeId => (tabs ? `${tab}/${app}` : app);
  const appOf = (node: NodeId): PageApp => {
    const app = apps![nameOf(node)];
    if (!app) throw new Error(`apps does not describe ${nameOf(node)}`);
    return app;
  };

  const findOpen = (node: NodeId): PageNode | undefined => {
    const found = pages.get(tabOf(node));
    return found?.hasLeft ? undefined : found;
  };

  const find = (node: NodeId): PageNode => {
    const found = findOpen(node);
    if (!found) throw new Error(`Node ${node} is not running`);
    return found;
  };

  /**
   * Opens a page with the runtime installed, or loads it again if it is still there. Its boot
   * step stays open.
   */
  const open = async (
    node: NodeId,
    configs: RuntimeConfig['apps'],
    { controlFiles, nowMs, life }: Omit<StartOptions, 'loadLater'>,
  ): Promise<PageNode> => {
    const tab = tabOf(node);
    const reloading = pages.get(tab);
    const page = reloading?.page ?? (await context.newPage());
    const loader = apps && new Loader(page, configs, { controlFiles: controlFiles === true, life });
    page.setDefaultTimeout(timeoutMs);
    const config: RuntimeConfig = {
      apps: configs,
      ...(events?.length && { events: describeEvents(events) }),
      ...(loader && { controlsScripts: true }),
      network: describeNetwork(network),
      runId,
      arrivalTimeoutMs: timeoutMs,
      startDateMs: startDate.getTime(),
      startMs: nowMs,
      life,
    };
    await reloading?.script.dispose();
    const script = await page.addInitScript({
      content: `(() => {${runtimeScript};__frontquakeRuntime.installInFrame(${JSON.stringify(config)});})();`,
    });
    const pageNode: PageNode = {
      page,
      script,
      ...(loader && { loader }),
      tab,
      started: new Set([node]),
      allowed: new Set(),
      loaded: new Set(),
      step: BOOT_STEP,
      hasLeft: false,
    };
    pages.set(tab, pageNode);
    if (apps) lives.push(pageNode);
    await loader?.install();
    await reloading?.loader?.uninstall();

    // The load event does not come as long as a script of the page is held back.
    const waitUntil = loader ? 'commit' : 'load';
    const response = await (reloading
      ? page.reload({ waitUntil })
      : page.goto(typeof url === 'string' ? url : url(tabs ? tab : node), { waitUntil }));
    if (response && response.status() >= 400) {
      throw new Error(`${response.url()} responded with status ${response.status()}`);
    }
    const version = await page.evaluate(
      (global) => (globalThis as unknown as Record<string, NodeRuntime>)[global]?.version,
      RUNTIME_GLOBAL,
    );
    if (version !== PROTOCOL_VERSION) {
      throw new Error(`The page speaks protocol ${version}, expected ${PROTOCOL_VERSION}`);
    }
    return pageNode;
  };

  /** Waits for the apps that have just come. */
  const greet = async ({ page, loader, tab, started, loaded }: PageNode): Promise<void> => {
    if (!loader) return;
    loader.check();
    for (const [name, { code, ready }] of Object.entries(apps!)) {
      const node = nodeIn(tab, name);
      const hasCome = code !== undefined || started.has(node);
      if (!hasCome || !loader.has(node) || loaded.has(node)) continue;
      if (ready) await limit(ready(page), `ready() for ${node}`);
      loaded.add(node);
    }
  };

  /** Loads what the page asks for and may have. */
  const finish = async (pageNode: PageNode): Promise<void> => {
    await command(pageNode, 'settle');
    await greet(pageNode);
  };

  /** Ends a step of a page, and reports the files that it wants by now. */
  const end = async (pageNode: PageNode, step: number): Promise<NodeEffects> =>
    withFiles(pageNode, await command(pageNode, 'endStep', step));

  /** Lets an app load as the rest of an open step. */
  const load = async (pageNode: PageNode, node: NodeId, step: number): Promise<NodeEffects> => {
    pageNode.allowed.add(node);
    pageNode.loader!.allow(node);
    await finish(pageNode);
    return end(pageNode, step);
  };

  /** Lets a file arrive or fail as a complete step. */
  const settleFile = async (
    how: 'release' | 'lose',
    file: FileId,
    nowMs: number,
  ): Promise<NodeEffects> => {
    const pageNode = find(nodeOf(file));
    const step = ++pageNode.step;
    await command(pageNode, 'beginStep', step, nowMs);
    await limit(pageNode.loader![how](file), `Loading ${file}`);
    await finish(pageNode);
    return end(pageNode, step);
  };

  /** Runs a command that is a complete step. */
  const move = async (
    name: 'fire' | 'send' | 'answer' | 'fail',
    id: TimerId | RequestId,
    nowMs: number,
  ): Promise<NodeEffects> => {
    const pageNode = find(nodeOf(id));
    const effects = await command(pageNode, name, ++pageNode.step, id, nowMs);
    await greet(pageNode);
    return withFiles(pageNode, effects);
  };

  /** Whether a page wanted code of the app, which shows that its patterns are right. */
  const wasAskedFor = (app: string): boolean =>
    lives.some(({ loader, tab }) => loader!.mayHaveAsked(nodeIn(tab, app)));

  return {
    // What BroadcastChannel provides between open pages.
    guarantees: { ordered: true, lossless: true, noDuplicates: true },
    environment: {
      host: 'playwright',
      browser: browser ? `${browser.browserType().name()} ${browser.version()}` : null,
      startDate: startDate.toISOString(),
    },

    async start(node, { loadLater, ...options }) {
      if (!appConfigs) {
        if (options.controlFiles) throw new Error(FILES_NEED_APPS);
        const opened = await open(node, [{ node }], options);
        if (ready) await limit(ready(opened.page), `ready() for ${node}`);
        return command(opened, 'endStep', BOOT_STEP);
      }
      const comesWithPage = appOf(node).code === undefined;
      const shared = findOpen(node);
      if (shared) {
        shared.started.add(node);
        if (comesWithPage) await finish(shared);
        if (comesWithPage || loadLater) return withFiles(shared, []);
        const step = ++shared.step;
        await command(shared, 'beginStep', step, options.nowMs);
        return load(shared, node, step);
      }
      const configs = appConfigs.map((app) => ({ ...app, node: nodeIn(tabOf(node), app.node) }));
      const opened = await open(node, configs, options);
      if (!comesWithPage && !loadLater) return load(opened, node, BOOT_STEP);
      await finish(opened);
      return end(opened, BOOT_STEP);
    },

    async leave(node, how, nowMs) {
      if (apps && !tabs) {
        throw new Error(`With apps but no tabs, the operation ${how} is not supported`);
      }
      const pageNode = find(node);
      // An app that crashes is not told, but what it did since its last step still counts.
      const effects = await (how === 'crash'
        ? command(pageNode, 'takeActions')
        : command(pageNode, 'leave', ++pageNode.step, nowMs));
      // A reload needs the same page again, because that keeps its session storage.
      if (how !== 'reload') {
        await limit(pageNode.page.close(), `Closing ${tabOf(node)}`);
        pages.delete(tabOf(node));
      }
      pageNode.hasLeft = true;
      return effects;
    },

    sharing: (node) => (apps ? Object.keys(apps).map((app) => nodeIn(tabOf(node), app)) : [node]),

    async invoke(node, op, args, nowMs) {
      const pageNode = find(node);
      if (apps && op === LOAD) {
        if (appOf(node).code === undefined) {
          throw new Error(`${node} comes with the page, so it cannot be loaded. Give it a code`);
        }
        if (pageNode.allowed.has(node)) {
          const reason = `${node} is already loaded`;
          return { outcome: { status: 'failed', reason }, effects: [] };
        }
        const step = ++pageNode.step;
        await command(pageNode, 'beginStep', step, nowMs);
        return { outcome: { status: 'ok' }, effects: await load(pageNode, node, step) };
      }
      const operation = operations[op];
      if (!operation) throw new Error(`Unknown operation: ${op}`);
      if (apps && !pageNode.loaded.has(node)) {
        return { outcome: { status: 'failed', reason: `${node} is not loaded` }, effects: [] };
      }
      const step = ++pageNode.step;
      await command(pageNode, 'beginStep', step, nowMs);
      const outcome = await limit(
        attempt(operation(pageNode.page, args, nameOf(node))),
        `${op} on ${node}`,
      );
      if (pageNode.page.isClosed()) throw new Error(`The page of ${node} closed during ${op}`);
      // It may have opened a part of the page that needs more code.
      if (pageNode.loader) await finish(pageNode);
      return { outcome, effects: await end(pageNode, step) };
    },

    async deliver(to, msgId, { keep, nowMs }) {
      const pageNode = find(nodeOf(to));
      const effects = await command(pageNode, 'deliver', ++pageNode.step, to, msgId, keep, nowMs);
      await greet(pageNode);
      return withFiles(pageNode, effects);
    },

    fire: (timer, nowMs) => move('fire', timer, nowMs),
    send: (request, nowMs) => move('send', request, nowMs),
    answer: (request, nowMs) => move('answer', request, nowMs),
    fail: (request, nowMs) => move('fail', request, nowMs),

    loadFile: (file, nowMs) => settleFile('release', file, nowMs),
    failFile: (file, nowMs) => settleFile('lose', file, nowMs),

    async discard(to, msgId) {
      await command(find(nodeOf(to)), 'discard', to, msgId);
    },

    async observe(node) {
      const { page, loaded } = find(node);
      if (apps && !loaded.has(node)) return null;
      return limit(observe(page, nameOf(node)), `observe() on ${node}`);
    },

    ...(observeServer && {
      observeServer: () => limit(Promise.resolve(observeServer()), 'observeServer()'),
    }),

    async stop(node) {
      const pageNode = pages.get(tabOf(node));
      if (!pageNode) return;
      await limit(pageNode.page.close(), `Closing ${node}`);
      if (!pageNode.allowed.has(node)) return;
      const { code, optional } = appOf(node);
      if (optional || wasAskedFor(nameOf(node))) return;
      throw new Error(
        `The page never asked for its code: ${String(code)}. ` +
          'If not every run opens this app, set optional: true.',
      );
    },

    async quiet() {
      await sleep(quietMs);
      const effects = await Promise.all(
        [...pages.values()].map(async (page) =>
          withFiles(page, await command(page, 'takeActions')),
        ),
      );
      return effects.flat() satisfies NodeEffects;
    },
  };
}

/** Adds the files that a page has wanted since it was last asked. */
function withFiles({ loader }: PageNode, effects: NodeEffects): NodeEffects {
  const files = loader?.takeAsked() ?? [];
  return [...effects, ...files.map((file) => ({ type: 'file', file }) as const)];
}

function describeNetwork({ uncontrolled = [] }: NonNullable<PageHostOptions['network']> = {}) {
  if (uncontrolled.length === 0) return {};
  return { uncontrolled: uncontrolled.map((url) => `(?:${patternSource(url)})`).join('|') };
}

async function attempt(work: Promise<unknown>): Promise<OpOutcome> {
  try {
    const value = await work;
    return value === undefined ? { status: 'ok' } : { status: 'ok', value: value as Json };
  } catch (error) {
    const { name, message } = error instanceof Error ? error : new Error(String(error));
    // Later lines hold Playwright's call log, whose timings differ between runs.
    const reason = stripVTControlCharacters(message).split('\n')[0]!;
    return { status: name === 'TimeoutError' ? 'unknown' : 'failed', reason };
  }
}

/** Ids of endpoints, timers, requests and files start with their node. */
function nodeOf(id: EndpointId | TimerId | RequestId | FileId): NodeId {
  return id.slice(0, id.lastIndexOf('/'));
}
