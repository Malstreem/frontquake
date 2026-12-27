import type { FileRecord, FileId, NodeId } from '../protocol.js';
import { patternSource, withoutQuery } from '../pattern.js';
import type { Layout } from '../tabs.js';
import type { FileRule } from '../types.js';
import type { Circumstances, RunContext, ActionOf, FileStep, Finished } from './context.js';

export const FILE_ONLY_ONCE = 'A file cannot be duplicated: a page runs each one once';
/** What a file policy sees as the other end of the link. */
const SERVER = 'server';

/** The files that apps are made of, on their way to the page. */
export class Files {
  readonly #run: RunContext;
  readonly #faults: readonly FileRule[];
  readonly #waiting = new Map<FileId, FileRecord>();
  readonly #ids = new Set<FileId>();
  /** Files decided so far, by node. */
  readonly #counts = new Map<NodeId, number>();

  constructor(run: RunContext, faults: readonly FileRule[] = []) {
    this.#run = run;
    this.#faults = faults;
  }

  has(id: FileId): boolean {
    return this.#waiting.has(id);
  }

  /** Whether an app is still waiting for a file. */
  get areUnderWay(): boolean {
    return this.#waiting.size > 0;
  }

  /** Decides when a file arrives, or that it fails. */
  act(action: ActionOf<'file'>, { stray, cause }: Circumstances): NodeId {
    const { nowMs, decisions, layout } = this.#run;
    const { id, node } = action.file;
    if (this.#ids.has(id)) throw new Error(`File reused: ${id}`);
    this.#ids.add(id);
    const file = { id, node, url: withoutQuery(action.file.url) };
    this.#waiting.set(id, file);
    const asked = this.#run.record('file.asked', { ...describe(file), stray }, { node, cause });

    const index = this.#counts.get(node) ?? 0;
    this.#counts.set(node, index + 1);
    const context = { link: { from: SERVER, to: node, channel: file.url }, index, nowMs };
    const { deliveries, by, lostAfterMs } = decisions.decide(
      'files',
      this.#faults,
      node,
      context,
      (rule) => matches(rule, file, layout),
    );
    if (deliveries.length > 1) throw new Error(FILE_ONLY_ONCE);
    const lost = deliveries.length === 0;
    const delayMs = deliveries[0]?.delayMs ?? lostAfterMs;
    const data = { ...describe(file), delayMs, by };
    const type = lost ? 'file.dropped' : 'file.scheduled';
    const decided = this.#run.record(type, data, { node, cause: asked });
    this.#run.schedule(nowMs + delayMs, { type: 'file', id, lost, decided });
    return node;
  }

  /** Lets a file arrive, or tells the page that it failed. */
  async arrive({ id, lost, decided }: FileStep): Promise<Finished> {
    const { host, nowMs } = this.#run;
    const file = this.#waiting.get(id)!;
    const { node } = file;
    // Before the step, because the page may ask for the same file again at once.
    this.#waiting.delete(id);
    const type = lost ? 'file.failed' : 'file.loaded';
    const cause = this.#run.record(type, describe(file), { node, cause: decided });
    this.#run.apply(await (lost ? host.failFile(id, nowMs) : host.loadFile(id, nowMs)), cause);
    return { node, cause };
  }

  /** Drops the files that a tab was waiting for when it went away. */
  forget(node: NodeId): void {
    for (const { id, node: owner } of [...this.#waiting.values()]) {
      if (owner === node) this.#waiting.delete(id);
    }
  }
}

function describe({ id, url }: FileRecord) {
  return { file: id, url };
}

function matches({ match = {} }: FileRule, { node, url }: FileRecord, layout: Layout): boolean {
  return (
    layout.covers(match.node, node) &&
    (match.url === undefined || new RegExp(patternSource(match.url)).test(url))
  );
}
