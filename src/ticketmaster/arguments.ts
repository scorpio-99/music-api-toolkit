import {
	checkedQueueTicket,
	nonNegativeNumber,
	optionalObject,
	positiveInteger,
	priorityRank,
	queueBound,
	rangeFailure,
	typeFailure,
	type Fail,
} from '../core/internal';
import { TICKETMASTER_PROVIDER } from './errors';
import type { TicketmasterRetryOverride } from './model';

/** The `Fail` of a call argument of a wrong shape: a `TypeError`. */
export const argumentFailure: Fail = typeFailure(TICKETMASTER_PROVIDER);
/** The `Fail` of a call argument out of its range: a `RangeError`. */
const outOfRange: Fail = rangeFailure(TICKETMASTER_PROVIDER);

const RETRY_OVERRIDE_FIELDS: readonly string[] = ['attempts', 'throttleAttempts', 'maxDelayMs'];

/** The fields of `TicketmasterCollapseUpsellOptions`. */
export const COLLAPSE_UPSELL_FIELDS: readonly string[] = [
	'upsellPattern',
	'addOnPattern',
	'dropOrphanAddOns',
];

/** A per-call `retry` checked as a call argument: `TypeError` for a value that is not an
 *  object or names a field the client does not read (`{ attemps: 1 }` would leave the client's
 *  figure in force without a word), `RangeError` for a figure out of range. */
export function assertRetryOverride(
	override: unknown,
): asserts override is TicketmasterRetryOverride | undefined {
	const checked = optionalObject(
		argumentFailure,
		'retry',
		override as object | undefined,
		RETRY_OVERRIDE_FIELDS,
	);
	if (checked === undefined) return;
	const { attempts, throttleAttempts, maxDelayMs } = checked as Record<string, unknown>;
	if (attempts !== undefined) positiveInteger(outOfRange, 'retry.attempts', attempts);
	if (throttleAttempts !== undefined)
		positiveInteger(outOfRange, 'retry.throttleAttempts', throttleAttempts);
	if (maxDelayMs !== undefined) nonNegativeNumber(outOfRange, 'retry.maxDelayMs', maxDelayMs);
}

/**
 * The options every read takes, checked before anything else happens: a wrong `priority` or
 * `retry` is refused on a cache hit too, not only when a request happens to be sent. A call
 * argument, so a wrong type is a `TypeError` and a figure out of range a `RangeError`.
 */
export function assertReadOptions(options: unknown): void {
	if (options === undefined) return;
	if (typeof options !== 'object' || options === null || Array.isArray(options)) {
		throw new TypeError('ticketmaster: the options must be an object.');
	}
	const { priority, retry, ticket, maxQueueMs, collapseUpsells } = options as {
		priority?: unknown;
		retry?: unknown;
		ticket?: unknown;
		maxQueueMs?: unknown;
		collapseUpsells?: unknown;
	};
	priorityRank(priority, 'ticketmaster');
	assertRetryOverride(retry);
	checkedQueueTicket(ticket, TICKETMASTER_PROVIDER);
	if (maxQueueMs !== undefined) queueBound(outOfRange, 'maxQueueMs', maxQueueMs);
	// The list reads' own collapse setting: an unknown field would leave the default in force.
	if (collapseUpsells !== undefined && typeof collapseUpsells !== 'boolean') {
		optionalObject(argumentFailure, 'collapseUpsells', collapseUpsells as object, COLLAPSE_UPSELL_FIELDS);
	}
}
