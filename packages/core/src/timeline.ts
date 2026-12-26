import { descriptionOf, dataOf } from './events.js';
import type { Json } from './protocol.js';
import type { TraceEvent, Trace } from './types.js';

/** Who acts when a request arrives. */
export const SERVER = 'server';

export interface TimelineOptions {
  /** Shows only this many of the last lines. Default: all. */
  readonly last?: number;
  /** Stops before the event with this `seq`. */
  readonly before?: number;
}

export interface Line {
  readonly event: TraceEvent;
  readonly who: string;
  readonly text: string;
}

/** Tells in plain words what happened in a run, one line for each thing that matters. */
export function formatTimeline(
  { header, events }: Pick<Trace, 'header' | 'events'>,
  { last = Infinity, before = events.length }: TimelineOptions = {},
): string {
  const all = tellStory(events).filter(({ event }) => event.seq < before);
  const lines = all.slice(Math.max(0, all.length - last));
  const width = Math.max(...[...namesOf({ header }), SERVER].map(({ length }) => length));
  const left = all.length - lines.length;
  return [
    ...(left > 0 ? [`      ... ${left} earlier lines`] : []),
    ...lines.map(({ event: { seq, atMs }, who, text }, i) => {
      // Repeating the time would hide which things happened at once.
      const time = lines[i - 1]?.event.atMs === atMs ? '' : `${atMs}ms`;
      return `${`#${seq}`.padStart(5)} ${time.padStart(8)}  ${who.padEnd(width)}  ${text}`;
    }),
  ].join('\n');
}

/** One line for each event that matters. */
export function tellStory(events: readonly TraceEvent[]): Line[] {
  const story = new Story(events);
  return events.flatMap((event) => story.tell(event));
}

class Story {
  readonly #events: readonly TraceEvent[];
  /** Who sent each message. */
  readonly #senders = new Map<string, string>();
  /** Timers that led to something worth telling. */
  readonly #usefulTimers = new Set<number>();

  constructor(events: readonly TraceEvent[]) {
    this.#events = events;
    for (const event of events) {
      const sent = dataOf(event, 'message.sent') ?? dataOf(event, 'message.stray');
      if (sent) this.#senders.set(sent.msgId, event.node ?? '');
      const cause = this.#causeOf(event);
      if (cause?.type === 'timer.fired' && this.#textOf(event) !== null) {
        this.#usefulTimers.add(cause.seq);
      }
    }
  }

  tell(event: TraceEvent): Line[] {
    // Messages of errors can have several lines.
    const text = this.#textOf(event)?.replace(/\s*\n\s*/g, ' ') ?? null;
    if (text === null) return [];
    const { byServer, isStray = field(event, 'stray') === true } = descriptionOf(event);
    return [
      {
        event,
        who: byServer ? SERVER : (event.node ?? ''),
        text: isStray ? `${text} (outside a controlled step)` : text,
      },
    ];
  }

  /** Null for what only the engine cares about. */
  #textOf(event: TraceEvent): string | null {
    const around = {
      cause: this.#causeOf(event),
      senderOf: (msgId: string) => this.#senders.get(msgId) ?? 'nobody',
      isUseful: ({ seq }: TraceEvent) => this.#usefulTimers.has(seq),
    };
    return descriptionOf(event).tell?.(event.data, around, event) ?? null;
  }

  #causeOf({ cause }: TraceEvent): TraceEvent | undefined {
    return cause === undefined ? undefined : this.#events[cause];
  }
}

/** The nodes of a run. One with a broken configuration has none. */
export function namesOf({ header }: Pick<Trace, 'header'>): readonly string[] {
  return (header.config as { nodes?: readonly string[] } | null)?.nodes ?? [];
}

/** One of the values that belong to an event. */
export function field({ data }: TraceEvent, name: string): Json | undefined {
  return (data as { readonly [key: string]: Json } | null)?.[name];
}
