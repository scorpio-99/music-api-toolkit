/** Who is waiting for a request. `high`: a read a person is waiting on. `normal`: bulk and
 *  fan-out reads (the default). `low`: background work that may wait behind everything else.
 *  A freed turn goes to a waiter of the highest priority; within one priority to the call that
 *  came first (`ticket`), then first come first served; a priority passed over for 10 s
 *  (`DEFAULT_AGING_MS`) gets the next turn. A running request is never pre-empted. */
export type RequestPriority = 'high' | 'normal' | 'low';

const RANKS: Readonly<Record<RequestPriority, number>> = Object.freeze({ high: 0, normal: 1, low: 2 });

/** The queue rank of a call's `priority` (`undefined`: `normal`); anything else than the three
 *  is a `TypeError`, an invalid call argument. */
export function priorityRank(priority: unknown, provider?: string): number {
	if (priority === undefined) return RANKS.normal;
	if (priority === 'high' || priority === 'normal' || priority === 'low') return RANKS[priority];
	throw new TypeError(
		`${provider === undefined ? '' : `${provider}: `}\`priority\` must be "high", "normal" or "low".`,
	);
}
