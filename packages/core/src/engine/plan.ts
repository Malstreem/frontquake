import { snapshot } from '../json.js';
import { patternSource } from '../pattern.js';
import type { NodeId, Json } from '../protocol.js';
import { createRng } from '../rng.js';
import type { NetworkRule, Experiment, PlannedOp, FileRule } from '../types.js';
import { FILE_ONLY_ONCE } from './files.js';
import { ONLY_ONCE } from './requests.js';
import { requireWhole } from './require.js';

const DEFAULT_MAX_STEPS = 10_000;

export function maxStepsOf({ maxSteps }: Experiment): number {
  return maxSteps ?? DEFAULT_MAX_STEPS;
}

/** Validates the experiment and expands its workload. */
export function planOf(experiment: Experiment): readonly PlannedOp[] {
  const { seed, nodes, workload, faults = [], network, files, settle, timers, only } = experiment;
  requireWhole('seed', seed, Number.MIN_SAFE_INTEGER);
  requireWhole('maxSteps', maxStepsOf(experiment), 1);
  if (settle) requireWhole('settle.rounds', settle.rounds);
  requireWhole('timers.runForMs', timers?.runForMs ?? 0);
  requireWhole('timers.settleForMs', timers?.settleForMs ?? 0);
  if (nodes.length === 0) throw new Error('An experiment needs at least one node');
  if (new Set(nodes).size !== nodes.length) throw new Error('Node ids must be unique');
  const requireNode = (node: NodeId, subject: string): void => {
    if (!nodes.includes(node)) throw new Error(`${subject} refers to unknown node ${node}`);
  };
  const requestFaults = network?.faults ?? [];
  const fileFaults = files?.faults ?? [];
  for (const { window } of [...faults, ...requestFaults, ...fileFaults]) {
    if (window && !(window.fromMs < window.untilMs)) {
      throw new Error('A fault window must end after it starts');
    }
  }
  for (const { policy } of requestFaults) {
    if (policy.kind === 'duplicate') throw new Error(ONLY_ONCE);
  }
  for (const { policy } of fileFaults) {
    if (policy.kind === 'duplicate') throw new Error(FILE_ONLY_ONCE);
  }
  const named = [
    ...faults.flatMap(({ match }) => [match?.from, match?.to]),
    ...[...requestFaults, ...fileFaults].map(({ match }) => match?.node),
  ];
  for (const node of named) if (node !== undefined) requireNode(node, 'A fault rule');
  for (const id of only?.faults ?? []) {
    const [group, label] = id.split('/');
    const rules = { messages: faults, network: requestFaults, files: fileFaults }[group!];
    if (!rules?.some(({ policy }, i) => `${i}:${policy.kind}` === label)) {
      throw new Error(`The fault ${id} in only does not belong to any rule`);
    }
  }
  const plan = only?.operations ?? workload(createRng(seed, 'workload'), nodes);
  for (const { node, op, atMs } of plan) {
    requireNode(node, `Operation ${op}`);
    requireWhole(`atMs of operation ${op}`, atMs);
  }
  return plan;
}

/** Everything about the experiment that is data rather than code. */
export function describeExperiment(experiment: Experiment, plan: readonly PlannedOp[]): Json {
  const { name, seed, nodes, faults = [], network, files, settle } = experiment;
  const { timers, invariants, allowStrays, only } = experiment;
  return snapshot({
    name,
    seed,
    nodes,
    plan,
    faults: faults.map(({ policy: { kind, params }, match, window }) => ({
      kind,
      params,
      match,
      window,
    })),
    network: network && { faults: describeRules(network.faults) },
    files: files && { faults: describeRules(files.faults) },
    settle,
    // The plan already holds the operations.
    only: only && { faults: only.faults },
    timers,
    invariants: invariants.map((invariant) => invariant.name),
    maxSteps: maxStepsOf(experiment),
    allowStrays: allowStrays ?? false,
  });
}

/** Rules that can name a URL, which may be a regular expression. */
function describeRules(rules: readonly (NetworkRule | FileRule)[] = []) {
  return rules.map(({ policy: { kind, params }, match, window }) => ({
    kind,
    params,
    match: match && { ...match, url: match.url && patternSource(match.url) },
    window,
  }));
}
