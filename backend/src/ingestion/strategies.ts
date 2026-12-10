/**
 * The ways a document can be chunked. The chunks of each strategy are stored side by
 * side, so that the strategies can be compared on the same question.
 */
export const STRATEGIES = ['structure', 'semantic'] as const;
export type Strategy = (typeof STRATEGIES)[number];

/** The chunks a question is matched against when the request does not name a strategy. */
export const DEFAULT_STRATEGY: Strategy = 'structure';
