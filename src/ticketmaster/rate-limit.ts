import type { ResponseHeadersLike } from '../core/internal';
import type { TicketmasterQuotaSnapshot, TicketmasterRateLimitEvent } from './model';

/** A header as a number; `NaN` when it is absent or empty (`Number(null)` would read as 0 and
 *  turn a missing header into "nothing left"). */
function headerNumber(headers: ResponseHeadersLike, name: string): number {
	const value = headers.get(name);
	if (value === null || value.trim() === '') return Number.NaN;
	return Number(value);
}

/** The `Rate-Limit*` headers of one response, or `null` when they carry no usable reading
 *  (`Rate-Limit` and `Rate-Limit-Available` must be numbers, the limit positive). The counter
 *  is kept per KEY on the server, so the reading covers every process using that key. */
export function parseTicketmasterRateLimitHeaders(
	headers: ResponseHeadersLike,
	now: number,
): TicketmasterQuotaSnapshot | null {
	const limit = headerNumber(headers, 'Rate-Limit');
	const available = headerNumber(headers, 'Rate-Limit-Available');
	if (!Number.isFinite(limit) || !Number.isFinite(available) || limit <= 0) return null;
	const over = headerNumber(headers, 'Rate-Limit-Over');
	const resetAt = headerNumber(headers, 'Rate-Limit-Reset');
	const snapshot: TicketmasterQuotaSnapshot = {
		limit,
		available,
		resetAt: Number.isFinite(resetAt) ? resetAt : 0,
		observedAt: now,
	};
	if (Number.isFinite(over)) snapshot.over = over;
	return snapshot;
}

export interface TicketmasterThrottle {
	kind: TicketmasterRateLimitEvent['kind'];
	errorCode: string | null;
}

/** Which budget a 429 reports, from the gateway's `fault.detail.errorcode`: the per-second
 *  one (`…SpikeArrestViolation`) or the day one (`…QuotaViolation`). Matched by suffix: the
 *  prefix is gateway detail. A body without a code, or with another one, is `unknown`. This is
 *  observed gateway behaviour, not a documented contract. */
export function classifyThrottle(body: unknown): TicketmasterThrottle {
	const raw = (body as { fault?: { detail?: { errorcode?: unknown } } } | null | undefined)?.fault?.detail
		?.errorcode;
	const errorCode = typeof raw === 'string' ? raw : null;
	if (errorCode?.endsWith('QuotaViolation') === true) return { kind: 'quota', errorCode };
	if (errorCode?.endsWith('SpikeArrestViolation') === true) return { kind: 'spike', errorCode };
	return { kind: 'unknown', errorCode };
}
