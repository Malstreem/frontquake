import { stableStringify, snapshot } from '../json.js';
import type { NodeId, Json } from '../protocol.js';
import type { RunContext } from './context.js';

/** The latest known state of every node and of the server. Records each change. */
export class Observations {
  readonly #run: RunContext;
  readonly #states = new Map<NodeId, Json>();
  #server: Json | undefined;

  constructor(run: RunContext) {
    this.#run = run;
  }

  /** Without closed tabs. */
  get states(): ReadonlyMap<NodeId, Json> {
    return this.#states;
  }

  get server(): Json {
    return this.#server ?? null;
  }

  /** Returns whether the state changed since it was last observed. */
  async observe(node: NodeId, cause?: number): Promise<boolean> {
    const state = snapshot(await this.#run.host.observe(node));
    if (isSame(this.#states.get(node), state)) return false;
    this.#states.set(node, state);
    this.#run.record('state.changed', { state }, { node, cause });
    return true;
  }

  /** Returns whether the server changed since it was last observed. */
  async observeServer(cause?: number): Promise<boolean> {
    const { host } = this.#run;
    if (!host.observeServer) return false;
    const state = snapshot(await host.observeServer());
    if (isSame(this.#server, state)) return false;
    this.#server = state;
    this.#run.record('server.changed', { state }, { cause });
    return true;
  }

  forget(node: NodeId): void {
    this.#states.delete(node);
  }
}

function isSame(previous: Json | undefined, state: Json): boolean {
  return previous !== undefined && stableStringify(previous) === stableStringify(state);
}
