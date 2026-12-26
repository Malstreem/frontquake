import { stableStringify } from './json.js';
import type { SendRecord, OpOutcome, Json } from './protocol.js';
import { isTabOperation } from './tabs.js';
import type { TraceEventType, RequestLeg, RunVerdict, TraceEvent, Leaving } from './types.js';

/**
 * Everything the reports know about the types of events. To add a type, add it to
 * `TraceEventType`. The compiler then asks for what is recorded and how it is described.
 */

const MAX_VALUE_LENGTH = 140;
const LEAVES: Record<Leaving, string> = { close: 'closes', crash: 'crashes', reload: 'reloads' };

// ---- What is recorded -----------------------------------------------------------

export type Phase = 'collecting' | 'checking' | 'settling' | 'booting' | 'running';

/** Something that a node did, perhaps outside a controlled step. */
interface Action {
  readonly stray: boolean;
}

/** One message on its way to one endpoint. */
interface Delivery {
  readonly msgId: string;
  readonly to: string;
}

/** What the fault rules made of a message. */
interface DecidedDelivery extends Delivery {
  /** The rules that changed something. */
  readonly by: readonly string[];
  /** Whether the real transport would never do this. */
  readonly exceedsTransport: boolean;
}

interface RequestData {
  readonly request: string;
  readonly method: string;
  /** Without its query. */
  readonly url: string;
}

interface DecidedRequest extends RequestData {
  readonly leg: RequestLeg;
  readonly delayMs: number;
  readonly by: readonly string[];
}

interface FileData {
  readonly file: string;
  /** Without its query. */
  readonly url: string;
}

interface DecidedFile extends FileData {
  readonly delayMs: number;
  readonly by: readonly string[];
}

export interface EventData {
  'experiment.started': { readonly config: string };
  'phase.entered': { readonly phase: Phase };
  'experiment.completed': { readonly verdict: RunVerdict };
  'node.registered': null;
  'node.stopped': null;
  'node.closed': { readonly how: Leaving };
  'node.opened': null;
  'node.error': { readonly error: string };
  'node.unmanaged': { readonly what: string };
  'endpoint.opened': Action & { readonly endpoint: string; readonly channel: string };
  'endpoint.closed': Action & { readonly endpoint: string };
  'op.invoked': { readonly op: string; readonly args: Json };
  'op.completed': { readonly op: string; readonly outcome: OpOutcome };
  'message.sent': SendRecord;
  'message.stray': SendRecord;
  'message.scheduled': DecidedDelivery & {
    readonly delayMs: number;
    readonly mayOvertake: boolean;
  };
  'message.dropped': DecidedDelivery;
  'message.duplicated': DecidedDelivery & { readonly copies: number };
  'message.received': Delivery;
  'message.undeliverable': Delivery;
  'timer.set': Action & { readonly timer: string; readonly delayMs: number };
  'timer.cleared': Action & { readonly timer: string };
  'timer.fired': { readonly timer: string };
  'event.sent': Action & { readonly event: string; readonly name: string; readonly preview: Json };
  'event.received': Action & { readonly event: string; readonly name: string };
  'listener.added': Action & { readonly name: string };
  'request.sent': Action & RequestData;
  'request.scheduled': DecidedRequest;
  'request.dropped': DecidedRequest;
  /** The status is null if the server could not be reached. */
  'request.handled': RequestData & { readonly status: number | null };
  'request.answered': RequestData & { readonly status: number };
  'request.failed': RequestData;
  'request.aborted': Action & RequestData;
  'file.asked': Action & FileData;
  'file.scheduled': DecidedFile;
  'file.dropped': DecidedFile;
  'file.loaded': FileData;
  'file.failed': FileData;
  'state.changed': { readonly state: Json };
  'server.changed': { readonly state: Json };
  'invariant.violated': { readonly invariant: string; readonly message: string };
}

/** The data of an event, if it has the type. */
export function dataOf<Type extends TraceEventType>(
  event: TraceEvent | undefined,
  type: Type,
): EventData[Type] | undefined {
  return event?.type === type ? (event.data as unknown as EventData[Type]) : undefined;
}

// ---- How it is described ----------------------------------------------------------

/** What a line about an event can say about others. */
export interface Surroundings {
  /** The event that led to this one. */
  readonly cause: TraceEvent | undefined;
  senderOf(msgId: string): string;
  /** Whether a timer led to something that has a line. */
  isUseful(timerFired: TraceEvent): boolean;
}

interface Description<Data> {
  /** For the first difference between two runs. Default: the data as JSON. */
  readonly brief?: (data: Data) => string;
  /**
   * What the node does, in plain words. Without it, or if it returns null, only the engine cares.
   */
  readonly tell?: (data: Data, around: Surroundings, event: TraceEvent) => string | null;
  /** The server does this, and not a node. */
  readonly byServer?: true;
  /** The type itself says that this happened outside a controlled step. */
  readonly isStray?: true;
  /** An arrow in the HTML report starts here. */
  readonly departs?: true;
  /** An arrow ends here, or on its way here. */
  readonly arrives?: 'safely' | 'never';
}

const sent: Description<SendRecord> = {
  brief: ({ msgId, preview }) => `${msgId} ${stableStringify(preview ?? null)}`,
  tell: ({ msgId, preview }) => `sends ${msgId} ${show(preview)}`,
  departs: true,
};

const DESCRIPTIONS: { readonly [Type in TraceEventType]: Description<EventData[Type]> } = {
  'experiment.started': {},
  'phase.entered': {
    tell: ({ phase }) => (phase === 'settling' ? 'Faults stop here' : null),
  },
  'experiment.completed': {},

  'node.registered': { tell: () => 'opens' },
  'node.stopped': {},
  'node.closed': { brief: ({ how }) => how, tell: ({ how }) => LEAVES[how] },
  'node.opened': {
    tell: (_, { cause }) => (dataOf(cause, 'op.invoked')?.op === 'reload' ? null : 'opens'),
  },
  'node.error': { tell: ({ error }) => `throws ${error}` },
  'node.unmanaged': { tell: ({ what }) => `uses something that is not controlled: ${what}` },

  'endpoint.opened': { tell: ({ channel }) => `listens on "${channel}"` },
  'endpoint.closed': {},

  'op.invoked': {
    brief: ({ op }) => op,
    tell({ op, args }) {
      if (isTabOperation(op)) return null;
      return `does ${op}${args === null || args === undefined ? '' : ` ${show(args)}`}`;
    },
  },
  'op.completed': {
    tell: ({ op, outcome }) =>
      outcome.status === 'ok' ? null : `fails to ${op}: ${outcome.reason ?? outcome.status}`,
  },

  'message.sent': sent,
  'message.stray': { ...sent, isStray: true },
  'message.scheduled': {
    brief: ({ msgId, delayMs, by }) => `${msgId} +${delayMs}ms${rules(by)}`,
  },
  'message.dropped': {
    brief: ({ msgId, by }) => `${msgId}${rules(by)}`,
    tell: ({ msgId, by }, { senderOf }) =>
      `never gets ${msgId} from ${senderOf(msgId)}${because(by)}`,
    arrives: 'never',
  },
  'message.duplicated': {
    brief: ({ msgId, by }) => `${msgId}${rules(by)}`,
    tell: ({ msgId, copies, by }, { senderOf }) =>
      `will get ${msgId} from ${senderOf(msgId)} ${copies} times${because(by)}`,
  },
  'message.received': {
    brief: ({ msgId }) => msgId,
    tell: ({ msgId }, { senderOf, cause }) =>
      `gets ${msgId} from ${senderOf(msgId)}${lateness(cause)}`,
    arrives: 'safely',
  },
  'message.undeliverable': {
    brief: ({ msgId }) => msgId,
    tell: ({ msgId }, { senderOf }) =>
      `no longer listens when ${msgId} from ${senderOf(msgId)} arrives`,
    arrives: 'never',
  },

  'timer.set': { brief: ({ timer, delayMs }) => `${timer} +${delayMs}ms` },
  'timer.cleared': { brief: ({ timer }) => timer },
  'timer.fired': {
    brief: ({ timer }) => timer,
    tell: ({ timer }, { isUseful }, event) => (isUseful(event) ? `timer ${timer} fires` : null),
  },

  'event.sent': {
    brief: ({ name, preview }) => `${name} ${stableStringify(preview ?? null)}`,
    tell: ({ name, preview }) => `emits ${name} ${show(preview)}`,
    departs: true,
  },
  'event.received': {
    brief: ({ name }) => name,
    tell: ({ name }, { cause }) => `hears ${name} from ${cause?.node ?? 'nobody'}`,
    arrives: 'safely',
  },
  'listener.added': { brief: ({ name }) => name },

  'request.sent': {
    brief: briefRequest,
    tell: (data) => `sends ${request(data)}`,
    departs: true,
  },
  'request.scheduled': { brief: briefLeg },
  'request.dropped': { brief: briefLeg },
  'request.handled': {
    brief: briefAnswer,
    tell: (data, { cause }) =>
      data.status === null
        ? `cannot be reached for ${request(data)}`
        : `answers ${request(data)} with ${data.status}${lateness(cause)}`,
    byServer: true,
    departs: true,
    arrives: 'safely',
  },
  'request.answered': {
    brief: briefAnswer,
    tell: (data, { cause }) =>
      `gets the answer to ${request(data)}: ${data.status}${lateness(cause)}`,
    arrives: 'safely',
  },
  'request.failed': {
    brief: briefRequest,
    tell(data, { cause }) {
      const dropped = dataOf(cause, 'request.dropped');
      if (!dropped) return `gets an error for ${request(data)}`;
      const lost = dropped.leg === 'request' ? 'it' : 'the answer';
      return `gets an error for ${request(data)}: ${lost} was lost${because(dropped.by)}`;
    },
    arrives: 'never',
  },
  'request.aborted': {
    brief: briefRequest,
    tell: (data) => `gives up on ${request(data)}`,
  },

  'file.asked': {
    brief: briefFile,
    tell: (data) => `asks for ${file(data)}`,
    departs: true,
  },
  'file.scheduled': { brief: briefArrival },
  'file.dropped': { brief: briefArrival },
  'file.loaded': {
    brief: briefFile,
    tell: (data, { cause }) => `loads ${file(data)}${lateness(cause)}`,
    arrives: 'safely',
  },
  'file.failed': {
    brief: briefFile,
    tell: (data, { cause }) =>
      `cannot load ${file(data)}: it was lost${because(dataOf(cause, 'file.dropped')?.by ?? [])}`,
    arrives: 'never',
  },

  'state.changed': {
    brief: ({ state }) => stableStringify(state ?? null),
    tell: ({ state }) => `now has ${show(state)}`,
  },
  'server.changed': {
    brief: ({ state }) => stableStringify(state ?? null),
    tell: ({ state }) => `now has ${show(state)}`,
    byServer: true,
  },
  'invariant.violated': {
    tell: ({ invariant, message }) => `${invariant} is broken: ${message}`,
  },
};

/** The description of an event, whose data has the matching type. */
export function descriptionOf({ type }: TraceEvent): Description<Json> {
  // A newer version may have recorded types that this one does not know.
  return (DESCRIPTIONS[type] as Description<never> | undefined as Description<Json>) ?? {};
}

function show(value: Json | undefined): string {
  const text = stableStringify(value ?? null);
  return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}...` : text;
}

function because(by: readonly string[]): string {
  return by.length > 0 ? ` (${by.join(', ')})` : '';
}

function rules(by: readonly string[]): string {
  return by.length > 0 ? ` by ${by.join(', ')}` : '';
}

/** How late something arrived, going by the event that decided it. */
function lateness(cause: TraceEvent | undefined): string {
  const decided =
    dataOf(cause, 'message.scheduled') ??
    dataOf(cause, 'request.scheduled') ??
    dataOf(cause, 'file.scheduled');
  return decided?.delayMs ? `, ${decided.delayMs}ms late${because(decided.by)}` : '';
}

/** Without the origin, which is nearly always the same. */
function pathOf({ url }: RequestData | FileData): string {
  return url.replace(/^\w+:\/\/[^/]*/, '') || '/';
}

function request(data: RequestData): string {
  return `${data.method} ${pathOf(data)} (${data.request})`;
}

function briefRequest(data: RequestData): string {
  return `${data.request} ${data.method} ${pathOf(data)}`;
}

function file(data: FileData): string {
  return `${pathOf(data)} (${data.file})`;
}

function briefFile(data: FileData): string {
  return `${data.file} ${pathOf(data)}`;
}

function briefArrival(data: DecidedFile): string {
  return `${briefFile(data)} +${data.delayMs}ms${rules(data.by)}`;
}

function briefLeg(data: DecidedRequest): string {
  return `${briefRequest(data)}, ${data.leg} +${data.delayMs}ms${rules(data.by)}`;
}

function briefAnswer(data: RequestData & { readonly status: number | null }): string {
  return `${briefRequest(data)} ${data.status ?? 'unreachable'}`;
}
