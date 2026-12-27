import type { NodeId } from './protocol.js';
import type { Experiment, Link } from './types.js';

/**
 * Operations that every experiment with a page per node has. Closing and reloading tell the app
 * beforehand, crashing does not.
 */
export const TAB_OPERATIONS = ['close', 'crash', 'reload', 'open'] as const;

export type TabOperation = (typeof TAB_OPERATIONS)[number];

export function isTabOperation(op: string): op is TabOperation {
  return (TAB_OPERATIONS as readonly string[]).includes(op);
}

/** Throws if an app has an operation of its own with the name of a built-in one. */
export function requireNoTabOperations(names: readonly string[]): void {
  const taken = names.find(isTabOperation);
  if (taken !== undefined) throw new Error(`The operation ${taken} is built in`);
}

/** The names in an experiment, and the nodes that they stand for. */
export class Layout {
  /** All nodes, such as `ann/cart`. Without tabs of several apps, just what the test names. */
  readonly nodes: readonly NodeId[];
  /** What tab operations name. Without tabs of several apps, each node is a tab. */
  readonly tabs: readonly string[];
  readonly #hasApps: boolean;

  constructor({ nodes, tabs }: Pick<Experiment, 'nodes' | 'tabs'>) {
    this.#hasApps = tabs !== undefined;
    this.nodes = tabs ? tabs.flatMap((tab) => nodes.map((app) => `${tab}/${app}`)) : nodes;
    this.tabs = tabs ?? nodes;
  }

  tabOf(node: NodeId): string {
    return this.#hasApps ? splitNode(node).tab : node;
  }

  nodesOf(tab: string): readonly NodeId[] {
    return this.nodes.filter((node) => this.tabOf(node) === tab);
  }

  /** Whether a name in a fault rule means this node: its own, or that of its app or its tab. */
  covers(name: string | undefined, node: NodeId): boolean {
    if (name === undefined || name === node) return true;
    if (!this.#hasApps) return false;
    const { tab, app } = splitNode(node);
    return name === tab || name === app;
  }

  /** A rule that names a tab leaves alone what its apps tell each other. */
  coversLink({ from, to }: Partial<Link>, link: Link): boolean {
    const namesTab = [from, to].some((name) => name !== undefined && this.tabs.includes(name));
    const staysInside = this.#hasApps && this.tabOf(link.from) === this.tabOf(link.to);
    return this.covers(from, link.from) && this.covers(to, link.to) && !(namesTab && staysInside);
  }
}

/** The parts of a name such as `ann/cart`. A node without a tab is just an app. */
export function splitNode(node: NodeId): { readonly tab: string; readonly app: string } {
  const at = node.indexOf('/');
  return { tab: node.slice(0, Math.max(at, 0)), app: node.slice(at + 1) };
}
