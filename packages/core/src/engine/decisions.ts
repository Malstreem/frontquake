import { type Decision, DELIVER_NOW, decide } from '../faults.js';
import type { FaultContext, Experiment, FaultRule, FaultId } from '../types.js';

/** Asks the fault rules, and keeps a list of every fault that happened. */
export class Decisions {
  /** Every fault so far, in order. */
  readonly faults: FaultId[] = [];
  /** Faults happen only while the workload runs. */
  active = false;
  readonly #experiment: Experiment;

  constructor(experiment: Experiment) {
    this.#experiment = experiment;
  }

  decide<Rule extends Pick<FaultRule, 'policy' | 'window'>>(
    group: 'messages' | 'network' | 'files',
    rules: readonly Rule[],
    laneId: string,
    context: FaultContext,
    matches: (rule: Rule) => boolean,
  ): Decision {
    if (!this.active) return { ...DELIVER_NOW, by: [], lostAfterMs: 0 };
    const { seed, only } = this.#experiment;
    const name = (label: string): FaultId => `${group}/${label}/${laneId}/${context.index}`;
    const allows = (label: string) => !only || only.faults.includes(name(label));
    const decision = decide(rules, seed, laneId, context, matches, allows);
    this.faults.push(...decision.by.map(name));
    return decision;
  }
}
