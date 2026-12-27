import { matchesLink } from '../faults.js';
import type { EndpointRecord, EndpointId, SendRecord, MessageId, NodeId } from '../protocol.js';
import type { FaultRule } from '../types.js';
import type { Circumstances, DeliveryStep, RunContext, ActionOf, Finished } from './context.js';

/** Messages from one node to one endpoint. */
interface Lane {
  sent: number;
  lastDueMs: number;
}

/** Messages between tabs, and the channels that they go through. */
export class Messages {
  readonly #run: RunContext;
  readonly #faults: readonly FaultRule[];
  readonly #endpoints = new Map<EndpointId, EndpointRecord>();
  readonly #lanes = new Map<string, Lane>();
  /** Deliveries still queued, by endpoint and message. */
  readonly #copies = new Map<string, number>();
  /** Dropped messages the host is still holding. */
  readonly #discards: { readonly msgId: MessageId; readonly to: EndpointId }[] = [];

  constructor(run: RunContext, faults: readonly FaultRule[] = []) {
    this.#run = run;
    this.#faults = faults;
  }

  /** Whether a message has not arrived yet. */
  get areUnderWay(): boolean {
    return this.#copies.size > 0;
  }

  act(action: ActionOf<'open' | 'close' | 'send'>, { stray, cause }: Circumstances): NodeId {
    switch (action.type) {
      case 'open': {
        const { id, node, channel } = action.endpoint;
        if (this.#endpoints.has(id)) throw new Error(`Endpoint reused: ${id}`);
        this.#endpoints.set(id, action.endpoint);
        this.#run.record('endpoint.opened', { endpoint: id, channel, stray }, { node, cause });
        return node;
      }
      case 'close': {
        const { id, node } = this.#endpoint(action.endpoint);
        this.#endpoints.delete(id);
        this.#run.record('endpoint.closed', { endpoint: id, stray }, { node, cause });
        return node;
      }
      case 'send': {
        const from = this.#endpoint(action.send.from);
        const type = stray ? 'message.stray' : 'message.sent';
        const sent = this.#run.record(type, action.send, { node: from.node, cause });
        // Recipients are fixed now: a channel opened later never sees this message.
        for (const to of [...this.#endpoints.values()]) {
          if (to.channel === from.channel && to.id !== from.id) {
            this.#route(action.send, from, to, sent);
          }
        }
        return from.node;
      }
    }
  }

  /** Returns nothing if the endpoint is gone, because then no node did anything. */
  async deliver({ msgId, to, scheduled }: DeliveryStep): Promise<Finished | undefined> {
    const { node } = to;
    const key = `${to.id}<${msgId}`;
    const remaining = (this.#copies.get(key) ?? 1) - 1;
    if (remaining > 0) this.#copies.set(key, remaining);
    else this.#copies.delete(key);

    const data = { msgId, to: to.id };
    const origin = { node, cause: scheduled };
    if (!this.#endpoints.has(to.id)) {
      this.#run.record('message.undeliverable', data, origin);
      return undefined;
    }
    const cause = this.#run.record('message.received', data, origin);
    const options = { keep: remaining > 0, nowMs: this.#run.nowMs };
    this.#run.apply(await this.#run.host.deliver(to.id, msgId, options), cause);
    return { node, cause };
  }

  /** Lets the host forget the messages that were dropped. */
  async flushDiscards(): Promise<void> {
    for (const { msgId, to } of this.#discards.splice(0)) {
      if (this.#endpoints.has(to)) await this.#run.host.discard(to, msgId);
    }
  }

  /** Drops the channels of a tab that is gone. What it has sent is still on its way. */
  forget(node: NodeId): void {
    for (const { id, node: owner } of [...this.#endpoints.values()]) {
      if (owner === node) this.#endpoints.delete(id);
    }
  }

  /** Decides what happens to one message on its way to one endpoint. */
  #route({ msgId }: SendRecord, from: EndpointRecord, to: EndpointRecord, sent: number): void {
    const { nowMs, host, decisions, layout } = this.#run;
    const laneId = `${from.node}>${to.id}`;
    const lane = this.#lanes.get(laneId) ?? { sent: 0, lastDueMs: 0 };
    this.#lanes.set(laneId, lane);
    const context = {
      link: { from: from.node, to: to.node, channel: from.channel },
      index: lane.sent++,
      nowMs,
    };
    const { deliveries, mayOvertake, by } = decisions.decide(
      'messages',
      this.#faults,
      laneId,
      context,
      (rule) => matchesLink(rule, context.link, layout),
    );

    const { guarantees } = host;
    const origin = { node: to.node, cause: sent };
    const target = { msgId, to: to.id, by };
    if (deliveries.length === 0) {
      const exceedsTransport = guarantees.lossless;
      this.#run.record('message.dropped', { ...target, exceedsTransport }, origin);
      this.#discards.push({ msgId, to: to.id });
      return;
    }
    if (deliveries.length > 1) {
      const data = { ...target, copies: deliveries.length };
      const exceedsTransport = guarantees.noDuplicates;
      this.#run.record('message.duplicated', { ...data, exceedsTransport }, origin);
    }
    this.#copies.set(`${to.id}<${msgId}`, deliveries.length);
    for (const { delayMs } of deliveries) {
      let dueMs = nowMs + delayMs;
      if (!mayOvertake) {
        dueMs = Math.max(dueMs, lane.lastDueMs);
        lane.lastDueMs = dueMs;
      }
      const data = { ...target, delayMs: dueMs - nowMs, mayOvertake };
      const exceedsTransport = mayOvertake && guarantees.ordered;
      const scheduled = this.#run.record(
        'message.scheduled',
        { ...data, exceedsTransport },
        origin,
      );
      this.#run.schedule(dueMs, { type: 'delivery', msgId, to, scheduled });
    }
  }

  #endpoint(id: EndpointId): EndpointRecord {
    const endpoint = this.#endpoints.get(id);
    if (!endpoint) throw new Error(`Host reported an unknown endpoint: ${id}`);
    return endpoint;
  }
}
