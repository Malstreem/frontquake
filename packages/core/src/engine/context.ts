import type {
  EndpointRecord,
  NodeEffects,
  NodeAction,
  MessageId,
  RequestId,
  TimerId,
  FileId,
  NodeId,
} from '../protocol.js';
import type { TraceEventType, RequestLeg, PlannedOp, NodeHost } from '../types.js';
import type { EventData } from '../events.js';
import type { Layout } from '../tabs.js';
import type { Decisions } from './decisions.js';

/** Where an event in the trace comes from. */
export interface Origin {
  readonly node?: NodeId;
  /** `seq` of the event that caused it. */
  readonly cause?: number | undefined;
}

/** What the run offers to the parts that each look after one kind of thing. */
export interface RunContext {
  readonly host: NodeHost;
  readonly decisions: Decisions;
  readonly layout: Layout;
  /** Virtual time of the current step. */
  readonly nowMs: number;
  /** Adds an event to the trace and returns its `seq`. */
  record<Type extends TraceEventType>(type: Type, data: EventData[Type], origin?: Origin): number;
  schedule(dueMs: number, step: Step): void;
  /** Takes in what nodes did, which can concern any part. */
  apply(effects: NodeEffects, cause: number): void;
}

/** A finished step: the node it ran on, and the event that whatever changed goes back to. */
export interface Finished {
  readonly node: NodeId;
  readonly cause: number;
}

export interface OperationStep {
  readonly type: 'op';
  readonly op: PlannedOp;
}

export interface DeliveryStep {
  readonly type: 'delivery';
  readonly msgId: MessageId;
  readonly to: EndpointRecord;
  /** `seq` of the `message.scheduled` event. */
  readonly scheduled: number;
}

export interface TimerStep {
  readonly type: 'timer';
  readonly id: TimerId;
}

export interface RequestStep {
  readonly type: 'request';
  readonly id: RequestId;
  readonly leg: RequestLeg;
  readonly lost: boolean;
  /** `seq` of the `request.scheduled` or `request.dropped` event. */
  readonly decided: number;
}

export interface FileStep {
  readonly type: 'file';
  readonly id: FileId;
  readonly lost: boolean;
  /** `seq` of the `file.scheduled` or `file.dropped` event. */
  readonly decided: number;
}

export type Step = OperationStep | DeliveryStep | RequestStep | TimerStep | FileStep;

/** The actions of some types. */
export type ActionOf<Type extends NodeAction['type']> = Extract<NodeAction, { type: Type }>;

/** How the run looks at an action that a node reported. */
export interface Circumstances {
  readonly stray: boolean;
  readonly cause: number | undefined;
}
