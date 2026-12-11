import { createClock, remainingMs, type Countdown } from './clock';
import { assertKnownFields, configFailure } from './config';
import { ConfigError, TimeoutError } from './errors';

/**
 * The place in line of ONE logical call. Take one when the call starts (`createQueueTicket`)
 * and hand it to every request the call makes: within a priority, every queue of the package
 * serves waiters by the call they belong to, in the order the calls were first seen by that
 * queue, and only then by arrival. A call that sends its requests one after the other keeps
 * its place for the second request instead of going to the back behind every call that
 * started after it, so ten such calls issued together finish one after the other rather than
 * all in the last stretch.
 *
 * A request without a ticket is placed like a call of its own (by arrival). Priority still
 * comes first: a ticket orders waiters of one priority. A ticket carries no state of its own and
 * may be used with any number of clients; each queue notes the moment it first sees it.
 */
export interface QueueTicket {
	readonly kind: 'queue-ticket';
}

export function createQueueTicket(): QueueTicket {
	return Object.freeze({ kind: 'queue-ticket' as const });
}

/** `true` for a value a queue accepts as a ticket. */
export function isQueueTicket(value: unknown): value is QueueTicket {
	return (
		typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'queue-ticket'
	);
}

/** `ticket` when it is left out or a ticket from `createQueueTicket`; anything else is a
 *  `TypeError`, its message prefixed `<provider>: ` when one is given. */
export function checkedQueueTicket(ticket: unknown, provider?: string): QueueTicket | undefined {
	if (ticket !== undefined && !isQueueTicket(ticket)) {
		const prefix = provider === undefined ? '' : `${provider}: `;
		throw new TypeError(`${prefix}\`ticket\` must be a ticket from \`createQueueTicket\`.`);
	}
	return ticket;
}

/**
 * A bound on the time ONE request may spend waiting for its turn, from the moment the deadline
 * is created (when the request is asked for) until it is sent. Every queue the request passes
 * (slots, rate budgets, a pause) is bounded by what is left; once it is spent the request is
 * taken out of the queue it is in and rejects with `error()` — a `TimeoutError` with `queued:
 * true` — without being sent.
 */
export interface QueueDeadline {
	/** The bound it was created with, in ms. */
	readonly maxQueueMs: number;
	/** What is left of it, in ms; zero or less once it is spent. Monotonic: a change of the
	 *  system clock neither extends nor shortens it. */
	remainingMs(): number;
	/** The rejection of a request that was not sent in time. */
	error(): TimeoutError;
}

export interface QueueDeadlineOptions {
	/** The module's short name: carried by the error and prefixing its message. */
	provider?: string | undefined;
	/** What was not sent, for the message. Default `'request'`. */
	subject?: string | undefined;
}

/** Starts the clock of a `QueueDeadline`. `maxQueueMs` must be a positive number (`RangeError`
 *  otherwise); `Infinity` is no bound. */
export function createQueueDeadline(maxQueueMs: number, options?: QueueDeadlineOptions): QueueDeadline {
	if (typeof maxQueueMs !== 'number' || !(maxQueueMs > 0)) {
		throw new RangeError(`\`maxQueueMs\` must be a positive number, got ${String(maxQueueMs)}.`);
	}
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null || Array.isArray(options)) {
			throw new ConfigError('the queue deadline options must be an object.');
		}
		assertKnownFields(configFailure(), '', options, ['provider', 'subject']);
	}
	const clock = createClock();
	const started: Countdown = { at: clock.now(), ms: maxQueueMs };
	const provider = options?.provider;
	const subject = options?.subject ?? 'request';
	return {
		maxQueueMs,
		remainingMs: () => remainingMs(started, clock.now()),
		error: () =>
			new TimeoutError(
				`${provider === undefined ? '' : `${provider}: `}${subject} not sent within ${maxQueueMs} ms: it was still waiting for its turn`,
				{ provider, timeoutMs: maxQueueMs, queued: true },
			),
	};
}

/** Where a waiter stands in a queue (`Semaphore.run`, `RateLimiter.acquire`). A bare number is
 *  the same as `{ priority: number }`. */
export interface QueuePlace {
	/** Lower numbers are served first. Default 0. A number; `NaN` is a `RangeError`. */
	priority?: number | undefined;
	/** The logical call the waiter belongs to (see `QueueTicket`). Default: none, a call of
	 *  its own. */
	ticket?: QueueTicket | undefined;
	/** Default: none, the waiter waits for as long as it takes. */
	deadline?: QueueDeadline | undefined;
}

export interface ResolvedPlace {
	priority: number;
	ticket: QueueTicket | undefined;
	deadline: QueueDeadline | undefined;
}

/** The place a queue works with; a wrong argument is a `TypeError` or `RangeError`. */
export function resolvePlace(place: number | QueuePlace | undefined): ResolvedPlace {
	if (place === undefined) return { priority: 0, ticket: undefined, deadline: undefined };
	if (typeof place === 'number')
		return { priority: checkedPriority(place), ticket: undefined, deadline: undefined };
	if (typeof place !== 'object' || place === null) {
		throw new TypeError(
			`a queue place must be a number or an object, got ${place === null ? 'null' : typeof place}.`,
		);
	}
	const { deadline } = place;
	const ticket = checkedQueueTicket(place.ticket);
	if (
		deadline !== undefined &&
		(typeof deadline !== 'object' ||
			deadline === null ||
			typeof deadline.remainingMs !== 'function' ||
			typeof deadline.error !== 'function')
	) {
		throw new TypeError('`deadline` must be a deadline from `createQueueDeadline`.');
	}
	return {
		priority: place.priority === undefined ? 0 : checkedPriority(place.priority),
		ticket,
		deadline,
	};
}

function checkedPriority(priority: unknown): number {
	if (typeof priority !== 'number' || Number.isNaN(priority)) {
		throw new RangeError(`\`priority\` must be a number, got ${String(priority)}.`);
	}
	return priority;
}
