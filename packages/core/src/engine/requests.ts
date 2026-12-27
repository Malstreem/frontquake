import { patternSource, withoutQuery } from '../pattern.js';
import type { RequestRecord, RequestId, NodeId } from '../protocol.js';
import type { Layout } from '../tabs.js';
import type { NetworkRule, RequestLeg } from '../types.js';
import type { Circumstances, RequestStep, RunContext, ActionOf, Finished } from './context.js';

export const ONLY_ONCE = 'A request cannot be duplicated: browsers never send one twice';
/** What a request policy sees as the other end of the link. */
const SERVER = 'server';

/** A request the app is waiting for. */
interface OpenRequest extends RequestRecord {
  /** Undefined until the server has answered, null if there is no answer. */
  status: number | null | undefined;
}

/** HTTP requests, on their way to the server and back. */
export class Requests {
  readonly #run: RunContext;
  readonly #faults: readonly NetworkRule[];
  readonly #open = new Map<RequestId, OpenRequest>();
  readonly #ids = new Set<RequestId>();
  /** Legs decided so far, by node and leg. */
  readonly #legs = new Map<string, number>();
  /** The nodes that are being told that their tab goes away. */
  readonly #leaving = new Set<NodeId>();

  constructor(run: RunContext, faults: readonly NetworkRule[] = []) {
    this.#run = run;
    this.#faults = faults;
  }

  has(id: RequestId): boolean {
    return this.#open.has(id);
  }

  /** Whether an app is still waiting for an answer. */
  get areUnderWay(): boolean {
    return this.#open.size > 0;
  }

  act(
    action: ActionOf<'request' | 'request-handled' | 'request-abort'>,
    { stray, cause }: Circumstances,
  ): NodeId {
    switch (action.type) {
      case 'request': {
        const { url } = action.request;
        const request = { ...action.request, url: withoutQuery(url), status: undefined };
        const { id, node } = request;
        if (this.#ids.has(id)) throw new Error(`Request reused: ${id}`);
        this.#ids.add(id);
        this.#open.set(id, request);
        const data = { ...describe(request), stray };
        const sent = this.#run.record('request.sent', data, { node, cause });
        // The host decides which requests outlive their tab, and nobody hears the answer.
        if (!this.#leaving.has(node)) this.#schedule(request, 'request', sent);
        return node;
      }
      case 'request-handled': {
        const request = this.#request(action.request);
        const { id, node } = request;
        if (request.status !== undefined) {
          throw new Error(`Host reported request ${id} as handled twice`);
        }
        request.status = action.status;
        const data = { ...describe(request), status: action.status };
        const handled = this.#run.record('request.handled', data, { node, cause });
        if (!this.#leaving.has(node)) this.#schedule(request, 'response', handled);
        return node;
      }
      case 'request-abort': {
        const request = this.#request(action.request);
        const { id, node } = request;
        this.#open.delete(id);
        this.#run.record('request.aborted', { ...describe(request), stray }, { node, cause });
        return node;
      }
    }
  }

  /** Lets one leg of a request arrive, or tells the app that it was lost. */
  async transfer({ id, leg, lost, decided }: RequestStep): Promise<Finished> {
    const { host, nowMs } = this.#run;
    const request = this.#request(id);
    const { node, status } = request;
    if (leg === 'request' && !lost) {
      this.#run.apply(await host.send(id, nowMs), decided);
      if (this.#open.has(id) && request.status === undefined) {
        throw new Error(`Host did not report what became of request ${id}`);
      }
      return { node, cause: decided };
    }
    const failed = lost || status === null;
    const data = failed ? describe(request) : { ...describe(request), status };
    const type = failed ? 'request.failed' : 'request.answered';
    const cause = this.#run.record(type, data, { node, cause: decided });
    this.#run.apply(await (failed ? host.fail(id, nowMs) : host.answer(id, nowMs)), cause);
    // Only now, because the reply may report that a stray had already aborted it.
    this.#open.delete(id);
    return { node, cause };
  }

  /** From now on nobody hears the answers that this node asks for. `forget` follows. */
  startLeaving(node: NodeId): void {
    this.#leaving.add(node);
  }

  /** Drops the requests of a tab that is gone. */
  forget(node: NodeId): void {
    this.#leaving.delete(node);
    for (const { id, node: owner } of [...this.#open.values()]) {
      if (owner === node) this.#open.delete(id);
    }
  }

  /** Decides when one leg of a request arrives, or that it is lost. */
  #schedule(request: OpenRequest, leg: RequestLeg, cause: number): void {
    const { nowMs, decisions, layout } = this.#run;
    const { id, node, method, url } = request;
    const laneId = `${node}/${leg}`;
    const index = this.#legs.get(laneId) ?? 0;
    this.#legs.set(laneId, index + 1);
    const [from, to] = leg === 'request' ? [node, SERVER] : [SERVER, node];
    const context = { link: { from, to, channel: `${method} ${url}` }, index, nowMs };
    const { deliveries, by, lostAfterMs } = decisions.decide(
      'network',
      this.#faults,
      laneId,
      context,
      (rule) => matches(rule, request, leg, layout),
    );
    if (deliveries.length > 1) throw new Error(ONLY_ONCE);
    const lost = deliveries.length === 0;
    const delayMs = deliveries[0]?.delayMs ?? lostAfterMs;
    const data = { ...describe(request), leg, delayMs, by };
    const type = lost ? 'request.dropped' : 'request.scheduled';
    const decided = this.#run.record(type, data, { node, cause });
    this.#run.schedule(nowMs + delayMs, { type: 'request', id, leg, lost, decided });
  }

  #request(id: RequestId): OpenRequest {
    const request = this.#open.get(id);
    if (!request) throw new Error(`Host reported an unknown request: ${id}`);
    return request;
  }
}

function describe({ id, method, url }: RequestRecord) {
  return { request: id, method, url };
}

function matches(
  { match = {} }: NetworkRule,
  request: RequestRecord,
  leg: RequestLeg,
  layout: Layout,
): boolean {
  const { url } = match;
  return (
    layout.covers(match.node, request.node) &&
    (match.leg ?? leg) === leg &&
    (match.method ?? request.method).toUpperCase() === request.method.toUpperCase() &&
    (url === undefined || new RegExp(patternSource(url)).test(request.url))
  );
}
