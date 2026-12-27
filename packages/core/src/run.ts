import type { Circumstances, RunContext, Finished, Origin, Step } from './engine/context.js';
import { Decisions } from './engine/decisions.js';
import { Files } from './engine/files.js';
import { Messages } from './engine/messages.js';
import { Observations } from './engine/observations.js';
import { PageEvents } from './engine/page-events.js';
import { describeExperiment, maxStepsOf, planOf } from './engine/plan.js';
import { Requests } from './engine/requests.js';
import { Timers } from './engine/timers.js';
import type { EventData, Phase } from './events.js';
import {
  type NodeEffects,
  PROTOCOL_VERSION,
  type NodeAction,
  type OpOutcome,
  type NodeId,
  type Json,
} from './protocol.js';
import { EventQueue } from './queue.js';
import { type TabOperation, isTabOperation, Layout } from './tabs.js';
import { fingerprint, Recorder } from './trace.js';
import type {
  TraceEventType,
  Experiment,
  RunHistory,
  RunVerdict,
  Invariant,
  PlannedOp,
  RunResult,
  Violation,
  NodeHost,
  OpRecord,
} from './types.js';

const DEFAULT_TIMER_MS = 5_000;
/** Loads the app of a node that shares its page. */
const LOAD = 'load';

/**
 * Runs one experiment. Always resolves: broken configuration and broken infrastructure both
 * give an `errored` result with whatever trace was collected.
 */
export async function runExperiment(experiment: Experiment, host: NodeHost): Promise<RunResult> {
  return new Run(experiment, host).execute();
}

/**
 * Takes one step after the other and passes each to the part that looks after it. The parts, in
 * `engine/`, do not know each other.
 */
class Run implements RunContext {
  readonly host: NodeHost;
  readonly decisions: Decisions;
  readonly layout: Layout;
  readonly #experiment: Experiment;
  readonly #maxSteps: number;

  readonly #recorder = new Recorder();
  readonly #queue = new EventQueue<Step>();
  readonly #messages: Messages;
  readonly #timers: Timers;
  readonly #requests: Requests;
  readonly #files: Files;
  readonly #pageEvents: PageEvents;
  readonly #observations: Observations;

  /** Running nodes, in the order they started. */
  readonly #started = new Set<NodeId>();
  /** How many times each node has started. */
  readonly #lives = new Map<NodeId, number>();
  /** Nodes whose app the workload loads. */
  readonly #loadedLater = new Set<NodeId>();
  readonly #operations: OpRecord[] = [];

  readonly #violations: Violation[] = [];
  readonly #problems: string[] = [];
  #errored = false;
  #controlLost = false;
  #nowMs = 0;
  #steps = 0;

  constructor(experiment: Experiment, host: NodeHost) {
    this.#experiment = experiment;
    this.host = host;
    this.#maxSteps = maxStepsOf(experiment);
    this.decisions = new Decisions(experiment);
    this.layout = new Layout(experiment);
    this.#messages = new Messages(this, experiment.faults);
    this.#timers = new Timers(this);
    this.#requests = new Requests(this, experiment.network?.faults);
    this.#files = new Files(this, experiment.files?.faults);
    this.#pageEvents = new PageEvents(this);
    this.#observations = new Observations(this);
  }

  async execute(): Promise<RunResult> {
    const { name, seed } = this.#experiment;
    let config: Json = null;
    try {
      const plan = planOf(this.#experiment, this.layout);
      config = describeExperiment(this.#experiment, plan, this.layout);
      this.record('experiment.started', { config: fingerprint(config) });
      await this.#drive(plan);
    } catch (error) {
      this.#errored = true;
      this.#problems.push(describeError(error));
    }

    this.#enter('collecting');
    let cleanupFailed = false;
    for (const node of this.#started) {
      try {
        await this.host.stop(node);
        this.record('node.stopped', null, { node });
      } catch (error) {
        cleanupFailed = true;
        this.#problems.push(`Stopping ${node} failed: ${describeError(error)}`);
      }
    }

    const verdict = this.#verdict(cleanupFailed);
    this.record('experiment.completed', { verdict });
    const environment = { host: this.host.environment, protocol: PROTOCOL_VERSION };
    return {
      verdict,
      violations: this.#violations,
      problems: this.#problems,
      waitingTimers: this.#timers.waiting,
      unheardEvents: this.#pageEvents.unheard,
      faults: this.decisions.faults,
      trace: this.#recorder.finish({ experiment: name, seed, config, environment }),
    };
  }

  // ---- For the parts ------------------------------------------------------------

  get nowMs(): number {
    return this.#nowMs;
  }

  record<Type extends TraceEventType>(type: Type, data: EventData[Type], origin?: Origin): number {
    return this.#recorder.record(type, this.#nowMs, data, origin);
  }

  schedule(dueMs: number, step: Step): void {
    this.#queue.push(dueMs, step);
  }

  /** Without a cause, nothing that the run did led to these effects. */
  apply(effects: NodeEffects, cause?: number): void {
    for (const action of effects) {
      const { stray = false, within } = action;
      const step = stray ? undefined : cause;
      const node = this.#act(action, {
        stray,
        // What a listener does is caused by the event it received, anything else by the step.
        cause: within === undefined ? step : (this.#pageEvents.receivedAs(within) ?? step),
      });
      if (stray) {
        // Counted as steps, so a page that sends forever still hits the budget.
        this.#steps++;
        this.#loseControl(`${node} acted outside a controlled step (${action.type})`, 'stray');
      }
    }
  }

  /** Passes an action to the part it concerns, and returns the node it belongs to. */
  #act(action: NodeAction, circumstances: Circumstances): NodeId {
    switch (action.type) {
      case 'open':
      case 'close':
      case 'send':
        return this.#messages.act(action, circumstances);
      case 'timer-set':
      case 'timer-clear':
        return this.#timers.act(action, circumstances);
      case 'request':
      case 'request-handled':
      case 'request-abort':
        return this.#requests.act(action, circumstances);
      case 'file':
        return this.#files.act(action, circumstances);
      case 'event':
      case 'event-received':
      case 'listen':
        return this.#pageEvents.act(action, circumstances);
      case 'error': {
        const { node, message } = action;
        this.record('node.error', { error: message }, { node, cause: circumstances.cause });
        return node;
      }
      case 'unmanaged': {
        const { node, what } = action;
        this.record('node.unmanaged', { what }, { node, cause: circumstances.cause });
        this.#loseControl(`${node}: ${what} is not controlled`, 'stray');
        return node;
      }
    }
  }

  // ---- Lifecycle --------------------------------------------------------------

  async #drive(plan: readonly PlannedOp[]): Promise<void> {
    const { settle, timers } = this.#experiment;
    const { nodes, tabs } = this.layout;

    this.#enter('booting');
    for (const { node, op } of plan) if (op === LOAD) this.#loadedLater.add(node);
    const inOrder = [...plan].sort((a, b) => a.atMs - b.atMs);
    for (const node of nodes) {
      const first = inOrder.find(
        (op) => op.node === this.layout.tabOf(node) && isTabOperation(op.op),
      );
      if (first?.op === 'open') continue;
      const cause = this.record('node.registered', null, { node });
      await this.#start(node, cause);
      await this.#observePage({ node, cause });
      await this.#messages.flushDiscards();
    }

    this.#enter('running');
    this.decisions.active = true;
    for (const op of plan) this.schedule(op.atMs, { type: 'op', op });
    const lastOpMs = plan.reduce((last, { atMs }) => Math.max(last, atMs), 0);
    const runUntilMs = lastOpMs + (timers?.runForMs ?? DEFAULT_TIMER_MS);
    let completed = this.#holds('always') && (await this.#drain(runUntilMs));

    if (completed) {
      this.#enter('settling');
      this.decisions.active = false;
      const targets = isTabOperation(settle?.op ?? '') ? tabs : nodes;
      for (let round = 0; completed && round < (settle?.rounds ?? 0); round++) {
        for (const node of targets) {
          if (!this.#isOpen(node)) continue;
          const op = { atMs: this.#nowMs, node, op: settle!.op };
          this.schedule(op.atMs, { type: 'op', op });
        }
        completed = await this.#drain(this.#nowMs, { deliverAll: true });
      }
      if (completed && this.#timers.waiting.length > 0) {
        const untilMs = this.#nowMs + (timers?.settleForMs ?? DEFAULT_TIMER_MS);
        completed = await this.#drain(untilMs, { deliverAll: true });
      }
    }

    this.#enter('checking');
    // A run that stopped early never settled, so final invariants would be meaningless.
    if (completed) this.#holds('final');
  }

  /**
   * Runs steps until nothing is left but timers due after `untilMs`. With `deliverAll`, those
   * fire too while messages, requests or files are still under way. Returns false if the run must
   * stop early.
   */
  async #drain(untilMs: number, { deliverAll = false } = {}): Promise<boolean> {
    for (;;) {
      const next = this.#next();
      const finished =
        next === undefined ||
        (next.item.type === 'timer' && next.dueMs > untilMs && !(deliverAll && this.#isWaiting()));
      if (finished) {
        const active = await this.#checkQuiet();
        if (!this.#holds('always')) return false;
        if (!active) return true;
      }
      if (this.#steps >= this.#maxSteps) {
        this.#loseControl(`Stopped after ${this.#maxSteps} steps`, 'budget');
        return false;
      }
      if (finished) continue;
      this.#queue.pop();
      // Strays are scheduled at the current time, so the clock never runs backwards.
      this.#nowMs = next.dueMs;
      const done = await this.#take(next.item);
      if (done) {
        this.#steps++;
        await this.#observePage(done);
      }
      await this.#messages.flushDiscards();
      if (!this.#holds('always')) return false;
    }
  }

  /** Whether anything is still on its way. */
  #isWaiting(): boolean {
    return [this.#messages, this.#requests, this.#files].some((part) => part.areUnderWay);
  }

  /** The next step. Skips cleared timers and aborted requests, which must not move the clock. */
  #next(): ReturnType<EventQueue<Step>['peek']> {
    for (;;) {
      const next = this.#queue.peek();
      const isGone =
        (next?.item.type === 'timer' && !this.#timers.has(next.item.id)) ||
        (next?.item.type === 'request' && !this.#requests.has(next.item.id)) ||
        (next?.item.type === 'file' && !this.#files.has(next.item.id));
      if (!isGone) return next;
      this.#queue.pop();
    }
  }

  /** Runs one step. Returns nothing if no node had a part in it. */
  #take(step: Step): Promise<Finished | undefined> {
    switch (step.type) {
      case 'op':
        return this.#invoke(step.op);
      case 'delivery':
        return this.#messages.deliver(step);
      case 'timer':
        return this.#timers.fire(step);
      case 'request':
        return this.#requests.transfer(step);
      case 'file':
        return this.#files.arrive(step);
    }
  }

  #verdict(cleanupFailed: boolean): RunVerdict {
    if (this.#errored) return 'errored';
    if (this.#violations.length > 0) return 'failed';
    // Checked after violations: failing to close a page must not hide a bug that was found.
    if (cleanupFailed) return 'errored';
    return this.#controlLost ? 'inconclusive' : 'passed';
  }

  // ---- Operations and tabs ------------------------------------------------------

  async #invoke(op: PlannedOp): Promise<Finished> {
    const { node, op: name, args = null } = op;
    const cause = this.record('op.invoked', { op: name, args }, { node });
    const outcome = await this.#perform(node, name, args, cause);
    this.#operations.push({ ...op, atMs: this.#nowMs, outcome });
    this.record('op.completed', { op: name, outcome }, { node, cause });
    return { node, cause };
  }

  async #perform(node: NodeId, name: string, args: Json, cause: number): Promise<OpOutcome> {
    if (isTabOperation(name)) return this.#changeTab(node, name, cause);
    if (!this.#started.has(node)) return { status: 'failed', reason: `${node} is closed` };
    const { outcome, effects } = await this.host.invoke(node, name, args, this.#nowMs);
    this.apply(effects, cause);
    return outcome;
  }

  async #changeTab(tab: string, how: TabOperation, cause: number): Promise<OpOutcome> {
    const nodes = this.layout.nodesOf(tab);
    const [first] = nodes as [NodeId];
    const page = this.host.sharing(first);
    if (page.some((node) => !nodes.includes(node))) {
      throw new Error(`${tab} shares its page, so the operation ${how} is not supported`);
    }
    const isOpen = this.#isOpen(tab);
    if (isOpen === (how === 'open')) {
      return { status: 'failed', reason: `${tab} is ${isOpen ? 'already open' : 'closed'}` };
    }
    if (how !== 'open') {
      if (nodes.some((node) => !page.includes(node))) {
        throw new Error(`The host does not keep the apps of ${tab} on one page`);
      }
      for (const node of nodes) this.#requests.startLeaving(node);
      this.apply(await this.host.leave(first, how, this.#nowMs), cause);
      for (const node of nodes) {
        this.#forget(node);
        this.record('node.closed', { how }, { node, cause });
      }
    }
    if (how === 'open' || how === 'reload') {
      for (const node of nodes) {
        await this.#start(node, this.record('node.opened', null, { node, cause }));
      }
    }
    return { status: 'ok' };
  }

  #isOpen(name: NodeId | string): boolean {
    return this.#started.has(name) || this.layout.nodesOf(name).some((n) => this.#started.has(n));
  }

  async #start(node: NodeId, cause: number): Promise<void> {
    const life = (this.#lives.get(node) ?? 0) + 1;
    this.#lives.set(node, life);
    // Before it has started, because a node that fails to start must be stopped too.
    this.#started.add(node);
    const controlFiles = this.#experiment.files !== undefined;
    // A page that comes back asks for its apps by itself.
    const loadLater = life === 1 && this.#loadedLater.has(node);
    const options = { loadLater, nowMs: this.#nowMs, life, ...(controlFiles && { controlFiles }) };
    this.apply(await this.host.start(node, options), cause);
  }

  /** Drops all that ends with a tab. */
  #forget(node: NodeId): void {
    this.#started.delete(node);
    for (const part of [
      this.#observations,
      this.#messages,
      this.#timers,
      this.#requests,
      this.#files,
      this.#pageEvents,
    ]) {
      part.forget(node);
    }
  }

  // ---- Checks -------------------------------------------------------------------

  /**
   * With nothing left to run, looks for activity that no step caused. Returns whether nodes
   * did anything, in which case there may be new deliveries.
   */
  async #checkQuiet(): Promise<boolean> {
    const effects = await this.host.quiet();
    this.apply(effects);
    await this.#messages.flushDiscards();
    for (const node of this.#started) {
      if (await this.#observations.observe(node)) {
        this.#loseControl(`${node} changed state outside a controlled step`, 'stray');
      }
    }
    if (await this.#observations.observeServer()) {
      this.#loseControl('The server changed outside a controlled step', 'stray');
    }
    return effects.length > 0;
  }

  /** Reads the state of every node that a step here can have changed, and the server. */
  async #observePage({ node, cause }: Finished): Promise<void> {
    const [first = node] = this.layout.nodesOf(node);
    for (const other of this.host.sharing(first)) {
      if (this.#started.has(other)) await this.#observations.observe(other, cause);
    }
    await this.#observations.observeServer(cause);
  }

  /** Evaluates every invariant of one kind. Returns whether all of them held. */
  #holds(when: Invariant['when']): boolean {
    let held = true;
    const history: RunHistory = {
      states: this.#observations.states,
      server: this.#observations.server,
      operations: this.#operations,
      events: this.#recorder.events,
    };
    for (const invariant of this.#experiment.invariants) {
      if (invariant.when !== when) continue;
      const cause = this.#recorder.events.length - 1;
      const message = invariant.check(history);
      if (message === null) continue;
      held = false;
      const data = { invariant: invariant.name, message };
      const seq = this.record('invariant.violated', data, { cause });
      this.#violations.push({ ...data, seq });
    }
    return held;
  }

  #enter(phase: Phase): void {
    this.record('phase.entered', { phase });
  }

  #loseControl(problem: string, reason: 'stray' | 'budget'): void {
    if (reason === 'stray' && this.#experiment.allowStrays) return;
    this.#controlLost = true;
    if (!this.#problems.includes(problem)) this.#problems.push(problem);
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
