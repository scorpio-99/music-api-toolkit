import { MusicApiError, RateLimitError, brandError, hasErrorBrand } from '../core/internal';
import type { MusicApiErrorOptions } from '../core/internal';
import type { TicketmasterEvent } from './model';

export const TICKETMASTER_PROVIDER = 'ticketmaster';

export interface TicketmasterQuotaErrorOptions extends MusicApiErrorOptions {
	/** Epoch ms the instance refuses calls until. */
	resetAtMs: number;
	/** The URL of the request that reported the spent budget; stored redacted. */
	url: string;
	/** The gateway's error code, when the body carried one. */
	code?: string | undefined;
}

/** The day budget of the key is spent. Thrown by the 429 that reports it and by every later
 *  call, without sending, until `resetAtMs`: nothing succeeds before the counter resets, and
 *  each attempt would still be counted. */
export class TicketmasterQuotaError extends RateLimitError {
	/** Epoch ms the instance refuses calls until. */
	readonly resetAtMs: number;

	constructor(message: string, options: TicketmasterQuotaErrorOptions) {
		super(message, {
			provider: options.provider ?? TICKETMASTER_PROVIDER,
			status: 429,
			url: options.url,
			code: options.code,
			cause: options.cause,
		});
		this.name = 'TicketmasterQuotaError';
		brandError(this, 'TicketmasterQuotaError');
		this.resetAtMs = options.resetAtMs;
	}
}

export interface TicketmasterDeepPagingErrorOptions extends MusicApiErrorOptions {
	/** The page size asked for. */
	size: number;
	/** The zero-based page number asked for. */
	page: number;
}

/** A request for a page past the deep-paging cap, refused before it is sent (assumed: the API
 *  answers it with a 400 that still costs a unit of the day budget). */
export class TicketmasterDeepPagingError extends MusicApiError {
	readonly size: number;
	readonly page: number;

	constructor(message: string, options: TicketmasterDeepPagingErrorOptions) {
		super(message, { provider: options.provider ?? TICKETMASTER_PROVIDER, cause: options.cause });
		this.name = 'TicketmasterDeepPagingError';
		brandError(this, 'TicketmasterDeepPagingError');
		this.size = options.size;
		this.page = options.page;
	}
}

export interface TicketmasterIncompleteResultErrorOptions extends MusicApiErrorOptions {
	/** The events of the requests that succeeded. */
	partial: readonly TicketmasterEvent[];
	/** How many of the `total` requests failed. */
	failed: number;
	/** The requests the list needed. */
	total: number;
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
	readonly partial: readonly TicketmasterEvent[];
	readonly failed: number;
	readonly total: number;

	constructor(message: string, options: TicketmasterIncompleteResultErrorOptions) {
		super(message, { provider: options.provider ?? TICKETMASTER_PROVIDER, cause: options.cause });
		this.name = 'TicketmasterIncompleteResultError';
		brandError(this, 'TicketmasterIncompleteResultError');
		this.partial = options.partial;
		this.failed = options.failed;
		this.total = options.total;
	}
}

/** A `TicketmasterQuotaError`, from either copy of the package (see `isMusicApiError`). */
export function isTicketmasterQuotaError(value: unknown): value is TicketmasterQuotaError {
	return hasErrorBrand(value, 'TicketmasterQuotaError');
}

/** A `TicketmasterDeepPagingError`, from either copy of the package (see `isMusicApiError`). */
export function isTicketmasterDeepPagingError(value: unknown): value is TicketmasterDeepPagingError {
	return hasErrorBrand(value, 'TicketmasterDeepPagingError');
}

/** A `TicketmasterIncompleteResultError`, from either copy of the package (see
 *  `isMusicApiError`). */
export function isTicketmasterIncompleteResultError(
	value: unknown,
): value is TicketmasterIncompleteResultError {
	return hasErrorBrand(value, 'TicketmasterIncompleteResultError');
}
