import type { EventId, NodeId } from '../protocol.js';
import type { UnheardEvent } from '../types.js';
import type { Circumstances, RunContext, ActionOf } from './context.js';

interface SentEvent {
  readonly unheard: Omit<UnheardEvent, 'nextListener'>;
  /** `seq` of the latest `event.received` event. Listeners run one after another. */
  received: number | undefined;
  nextListener: UnheardEvent['nextListener'];
  /** The page is gone, so whoever listens later could not have heard it. */
  isOver: boolean;
}

/** Events between apps on one page. They are recorded, but the browser delivers them. */
export class PageEvents {
  readonly #run: RunContext;
  readonly #sent = new Map<EventId, SentEvent>();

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
        const unheard = { seq, atMs, node, name };
        this.#sent.set(id, { unheard, received: undefined, nextListener: null, isOver: false });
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
        this.#run.record('listener.added', { name, stray }, { node, cause });
        const page = this.#run.host.sharing(node);
        for (const sent of this.#sent.values()) {
          const isMissed = sent.unheard.name === name && page.includes(sent.unheard.node);
          if (isMissed && !sent.isOver) sent.nextListener ??= { node, atMs };
        }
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
      .map(({ unheard, nextListener }) => ({ ...unheard, nextListener }));
  }

  /** Lets nobody count as late for the events of a tab that is gone. */
  forget(node: NodeId): void {
    for (const sent of this.#sent.values()) if (sent.unheard.node === node) sent.isOver = true;
  }

  #event(id: EventId): SentEvent {
    const event = this.#sent.get(id);
    if (!event) throw new Error(`Host reported an unknown event: ${id}`);
    return event;
  }
}
