import { MusicApiError, RateLimitError } from '../core/index';
import type { TicketmasterEvent } from './model';

export const TICKETMASTER_PROVIDER = 'ticketmaster';

/** The day budget of the key is spent. Thrown by the 429 that reports it and by every later
 *  call, without sending, until `resetAt`: nothing succeeds before the counter resets, and
 *  each attempt would still be counted. */
export class TicketmasterQuotaError extends RateLimitError {
	/** Epoch ms the instance refuses calls until. */
	readonly resetAt: number;

	constructor(resetAt: number, url: string, code?: string) {
		super('ticketmaster: the day quota of this key is spent; no request is sent until it resets', {
			provider: TICKETMASTER_PROVIDER,
			status: 429,
			url,
			code,
		});
		this.name = 'TicketmasterQuotaError';
		this.resetAt = resetAt;
	}
}

/** A request for a page past the deep-paging cap, refused before it is sent: the API answers
 *  it with a 400 that still costs a unit of the day budget. */
export class TicketmasterDeepPagingError extends MusicApiError {
	readonly size: number;
	readonly page: number;

	constructor(size: number, page: number) {
		super(
			`ticketmaster: page ${String(page)} at size ${String(size)} is past the deep-paging cap ((page + 1) * size must be <= 1000)`,
			{ provider: TICKETMASTER_PROVIDER },
		);
		this.name = 'TicketmasterDeepPagingError';
		this.size = size;
		this.page = page;
	}
}

/** A list that needed several requests, some of which failed. `partial` may be shown; it is
 *  never cached and must not be kept as "the list": the missing part would read as "no
 *  events". `cause` is the last failure. */
export class TicketmasterIncompleteResultError extends MusicApiError {
	readonly partial: TicketmasterEvent[];
	readonly failed: number;
	readonly total: number;

	constructor(partial: TicketmasterEvent[], failed: number, total: number, cause: unknown) {
		super(`ticketmaster: ${String(failed)} of ${String(total)} requests of this list failed`, {
			provider: TICKETMASTER_PROVIDER,
			cause,
		});
		this.name = 'TicketmasterIncompleteResultError';
		this.partial = partial;
		this.failed = failed;
		this.total = total;
	}
}
