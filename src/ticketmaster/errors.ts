import { MusicApiError, RateLimitError } from '../core/internal';
import type { TicketmasterEvent } from './model';

export const TICKETMASTER_PROVIDER = 'ticketmaster';

export interface TicketmasterQuotaErrorOptions {
	/** Epoch ms the instance refuses calls until. */
	resetAt: number;
	/** The URL of the request that reported the spent budget; stored redacted. */
	url: string;
	/** The gateway's error code, when the body carried one. */
	code?: string;
	cause?: unknown;
}

/** The day budget of the key is spent. Thrown by the 429 that reports it and by every later
 *  call, without sending, until `resetAt`: nothing succeeds before the counter resets, and
 *  each attempt would still be counted. */
export class TicketmasterQuotaError extends RateLimitError {
	/** Epoch ms the instance refuses calls until. */
	readonly resetAt: number;

	constructor(message: string, options: TicketmasterQuotaErrorOptions) {
		super(message, {
			provider: TICKETMASTER_PROVIDER,
			status: 429,
			url: options.url,
			code: options.code,
			cause: options.cause,
		});
		this.name = 'TicketmasterQuotaError';
		this.resetAt = options.resetAt;
	}
}

export interface TicketmasterDeepPagingErrorOptions {
	size: number;
	page: number;
	cause?: unknown;
}

/** A request for a page past the deep-paging cap, refused before it is sent: the API answers
 *  it with a 400 that still costs a unit of the day budget. */
export class TicketmasterDeepPagingError extends MusicApiError {
	readonly size: number;
	readonly page: number;

	constructor(message: string, options: TicketmasterDeepPagingErrorOptions) {
		super(message, { provider: TICKETMASTER_PROVIDER, cause: options.cause });
		this.name = 'TicketmasterDeepPagingError';
		this.size = options.size;
		this.page = options.page;
	}
}

export interface TicketmasterIncompleteResultErrorOptions {
	/** The events of the requests that succeeded. */
	partial: TicketmasterEvent[];
	/** How many of the `total` requests failed. */
	failed: number;
	total: number;
	/** The last failure. */
	cause?: unknown;
}

/**
 * A list that needed several requests, some of which failed.
 *
 * Thrown in exactly one place: `getEventsByAttraction` called with MORE THAN 50 attraction ids
 * (they are read in requests of 50), when at least one of those requests failed and at least
 * one succeeded. When every request fails the call rejects with the last failure itself, and
 * with 50 ids or fewer there is one request and this error cannot occur. `getEventsForArtist`
 * reads one attraction and never throws it; no other method does.
 *
 * `partial` may be shown; it is never cached and must not be kept as "the list": the missing
 * part would read as "no events". `cause` is the last failure.
 */
export class TicketmasterIncompleteResultError extends MusicApiError {
	readonly partial: TicketmasterEvent[];
	readonly failed: number;
	readonly total: number;

	constructor(message: string, options: TicketmasterIncompleteResultErrorOptions) {
		super(message, { provider: TICKETMASTER_PROVIDER, cause: options.cause });
		this.name = 'TicketmasterIncompleteResultError';
		this.partial = options.partial;
		this.failed = options.failed;
		this.total = options.total;
	}
}
