import type { EventId, NodeId } from '../protocol.js';
import type { UnheardEvent } from '../types.js';
import type { Circumstances, RunContext, ActionOf } from './context.js';

interface SentEvent {
  readonly unheard: Omit<UnheardEvent, 'nextListener'>;
  /** `seq` of the latest `event.received` event. Listeners run one after another. */
  received: number | undefined;
}

interface Listener {
  readonly name: string;
  readonly node: NodeId;
  /** `seq` of the `listener.added` event. */
  readonly seq: number;
  readonly atMs: number;
}

/** Events between apps on one page. They are recorded, but the browser delivers them. */
export class PageEvents {
  readonly #run: RunContext;
  readonly #sent = new Map<EventId, SentEvent>();
  readonly #listeners: Listener[] = [];

  constructor(run: RunContext) {
    this.#run = run;
  }

  act(
    action: ActionOf<'event' | 'event-received' | 'listen'>,
    { stray, cause }: Circumstances,
  ): NodeId {
    const { nowMs: atMs } = this.#run;
    switch (action.type) {
      case 'event': {
        const { id, node, name, preview } = action.event;
        if (this.#sent.has(id)) throw new Error(`Event reused: ${id}`);
        const data = { event: id, name, preview, stray };
        const seq = this.#run.record('event.sent', data, { node, cause });
        this.#sent.set(id, { unheard: { seq, atMs, node, name }, received: undefined });
        return node;
      }
      case 'event-received': {
        const { node, event } = action;
        const sent = this.#event(event);
        const { name, seq } = sent.unheard;
        const data = { event, name, stray };
        sent.received = this.#run.record('event.received', data, { node, cause: seq });
        return node;
      }
      case 'listen': {
        const { node, name } = action;
        const seq = this.#run.record('listener.added', { name, stray }, { node, cause });
        this.#listeners.push({ name, node, seq, atMs });
        return node;
      }
    }
  }

  /** `seq` of the event that started the listener which is running, if one is. */
  receivedAs(id: EventId): number | undefined {
    return this.#event(id).received;
  }

  /** Events that had no listener, in order. */
  get unheard(): UnheardEvent[] {
    return [...this.#sent.values()]
      .filter(({ received }) => received === undefined)
      .map(({ unheard }) => {
        const next = this.#listeners.find(
          ({ name, seq }) => name === unheard.name && seq > unheard.seq,
        );
        return { ...unheard, nextListener: next ? { node: next.node, atMs: next.atMs } : null };
      });
  }

  #event(id: EventId): SentEvent {
    const event = this.#sent.get(id);
    if (!event) throw new Error(`Host reported an unknown event: ${id}`);
    return event;
  }
}
