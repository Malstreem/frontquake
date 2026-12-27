/**
 * What it takes to run nodes somewhere, for `@frontquake/playwright` and other hosts. Unlike the
 * main entry, this can change in every release.
 */
export type * from './protocol.js';
export { patternSource } from './pattern.js';
export { requireNoTabOperations, type TabOperation, TAB_OPERATIONS, splitNode } from './tabs.js';
export type { Leaving, NodeHost, StartOptions, TransportGuarantees } from './types.js';
