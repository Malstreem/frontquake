import { stableStringify } from './json.js';
import type { Json } from './protocol.js';
import { splitNode } from './tabs.js';
import type { Invariant } from './types.js';

/**
 * After settling, every node reports the same state, or the same selected part of it. With `app`,
 * only the nodes that run this app in some tab are compared.
 */
export function converged(
  options:
    | ((state: Json) => Json)
    | { readonly app?: string; readonly select?: (state: Json) => Json } = {},
): Invariant {
  const { app, select = (state: Json) => state } =
    typeof options === 'function' ? { app: undefined, select: options } : options;
  const isCompared = (node: string) => app === undefined || splitNode(node).app === app;
  return {
    name: 'converged',
    when: 'final',
    check({ states, events }) {
      // Otherwise a misspelt name would always pass.
      if (app !== undefined && !events.some(({ node }) => node !== undefined && isCompared(node))) {
        throw new Error(`converged compares the app ${app}, but no tab has it`);
      }
      const compared = [...states].filter(([node]) => isCompared(node));
      const values = compared.map(([node, state]) => ({
        node,
        value: stableStringify(select(state)),
      }));
      if (new Set(values.map(({ value }) => value)).size <= 1) return null;
      return `nodes disagree: ${values.map(({ node, value }) => `${node}=${value}`).join(' ')}`;
    },
  };
}

/** No node reports an uncaught application error. */
export function noUncaughtErrors(): Invariant {
  return {
    name: 'noUncaughtErrors',
    when: 'always',
    check({ events }) {
      const error = events.find(({ type }) => type === 'node.error');
      return error ? `${error.node}: ${stableStringify(error.data)}` : null;
    },
  };
}
