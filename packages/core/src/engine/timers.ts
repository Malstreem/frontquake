import type { TimerId, NodeId } from '../protocol.js';
import type { WaitingTimer } from '../types.js';
import type { Circumstances, RunContext, TimerStep, ActionOf, Finished } from './context.js';
import { requireWhole } from './require.js';

interface Timer extends WaitingTimer {
  /** `seq` of the `timer.set` event. */
  readonly set: number;
}

/** Timers that are set but have not fired or been cleared. */
export class Timers {
  readonly #run: RunContext;
  readonly #waiting = new Map<TimerId, Timer>();

  constructor(run: RunContext) {
    this.#run = run;
  }

  has(id: TimerId): boolean {
    return this.#waiting.has(id);
  }

  /** Earliest first. */
  get waiting(): WaitingTimer[] {
    return [...this.#waiting.values()]
      .map(({ timer, node, dueMs }) => ({ timer, node, dueMs }))
      .sort((a, b) => a.dueMs - b.dueMs);
  }

  act(action: ActionOf<'timer-set' | 'timer-clear'>, { stray, cause }: Circumstances): NodeId {
    switch (action.type) {
      case 'timer-set': {
        const { id, node, delayMs } = action.timer;
        if (this.#waiting.has(id)) throw new Error(`Timer reused: ${id}`);
        requireWhole(`The delay of timer ${id}`, delayMs);
        const dueMs = this.#run.nowMs + delayMs;
        const data = { timer: id, delayMs, stray };
        const set = this.#run.record('timer.set', data, { node, cause });
        this.#waiting.set(id, { timer: id, node, dueMs, set });
        this.#run.schedule(dueMs, { type: 'timer', id });
        return node;
      }
      case 'timer-clear': {
        const { timer, node } = this.#timer(action.timer);
        this.#waiting.delete(timer);
        this.#run.record('timer.cleared', { timer, stray }, { node, cause });
        return node;
      }
    }
  }

  async fire({ id }: TimerStep): Promise<Finished> {
    const { node, set } = this.#timer(id);
    const cause = this.#run.record('timer.fired', { timer: id }, { node, cause: set });
    this.#run.apply(await this.#run.host.fire(id, this.#run.nowMs), cause);
    // Only now, because the reply may report that a stray had already cleared it.
    this.#waiting.delete(id);
    return { node, cause };
  }

  /** Drops the timers of a tab that is gone. */
  forget(node: NodeId): void {
    for (const { timer, node: owner } of [...this.#waiting.values()]) {
      if (owner === node) this.#waiting.delete(timer);
    }
  }

  #timer(id: TimerId): Timer {
    const timer = this.#waiting.get(id);
    if (!timer) throw new Error(`Host reported an unknown timer: ${id}`);
    return timer;
  }
}
