import { isQueueTicket } from '../core/internal';
import type { TicketmasterRetryOverride } from './model';

const PRIORITIES: readonly string[] = ['high', 'normal', 'low'];

/** A wrong value as message text, whatever its type. */
function shown(value: unknown): string {
	if (typeof value === 'string') return JSON.stringify(value);
	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
		return String(value);
	}
	return value === null ? 'null' : `a value of type ${typeof value}`;
}

const RETRY_OVERRIDE_FIELDS: readonly string[] = ['attempts', 'throttleAttempts', 'maxDelayMs'];

/** A per-call `retry` checked as a call argument: `TypeError` for a value that is not an
 *  object or names a field the client does not read (`{ attemps: 1 }` would leave the client's
 *  figure in force without a word), `RangeError` for a figure out of range. */
export function assertRetryOverride(
	override: unknown,
): asserts override is TicketmasterRetryOverride | undefined {
	if (override === undefined) return;
	if (typeof override !== 'object' || override === null || Array.isArray(override)) {
		throw new TypeError('ticketmaster: `retry` must be an object.');
	}
	for (const field of Object.keys(override)) {
		if (!RETRY_OVERRIDE_FIELDS.includes(field)) {
			throw new TypeError(
				`ticketmaster: unknown option \`retry.${field}\`; the options are ${RETRY_OVERRIDE_FIELDS.join(', ')}.`,
			);
		}
	}
	const { attempts, throttleAttempts, maxDelayMs } = override as Record<string, unknown>;
	for (const [name, value] of [
		['attempts', attempts],
		['throttleAttempts', throttleAttempts],
	] as const) {
		if (value !== undefined && (!Number.isInteger(value) || (value as number) < 1)) {
			throw new RangeError(
				`ticketmaster: \`retry.${name}\` must be a whole number of at least 1, got ${shown(value)}.`,
			);
		}
	}
	if (
		maxDelayMs !== undefined &&
		(typeof maxDelayMs !== 'number' || !Number.isFinite(maxDelayMs) || maxDelayMs < 0)
	) {
		throw new RangeError(
			`ticketmaster: \`retry.maxDelayMs\` must be a non-negative number, got ${shown(maxDelayMs)}.`,
		);
	}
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
	const { priority, retry, ticket, maxQueueMs } = options as {
		priority?: unknown;
		retry?: unknown;
		ticket?: unknown;
		maxQueueMs?: unknown;
	};
	if (priority !== undefined && (typeof priority !== 'string' || !PRIORITIES.includes(priority))) {
		throw new TypeError(
			`ticketmaster: \`priority\` must be 'high', 'normal' or 'low', got ${shown(priority)}.`,
		);
	}
	assertRetryOverride(retry);
	if (ticket !== undefined && !isQueueTicket(ticket)) {
		throw new TypeError('ticketmaster: `ticket` must be a ticket from `createQueueTicket`.');
	}
	if (
		maxQueueMs !== undefined &&
		maxQueueMs !== false &&
		!(typeof maxQueueMs === 'number' && maxQueueMs > 0)
	) {
		throw new RangeError(
			`ticketmaster: \`maxQueueMs\` must be a positive number or false, got ${shown(maxQueueMs)}.`,
		);
	}
}
