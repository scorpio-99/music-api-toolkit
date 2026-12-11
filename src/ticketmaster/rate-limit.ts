import type { ResponseHeadersLike } from '../core/internal';
import type { TicketmasterQuotaSnapshot, TicketmasterRateLimitEvent } from './model';
import type { TicketmasterRawFault } from './raw';

/** A header as a number; `NaN` when it is absent or empty (`Number(null)` would read as 0 and
 *  turn a missing header into "nothing left"). */
function headerNumber(headers: ResponseHeadersLike, name: string): number {
	const value = headers.get(name);
	if (value === null || value.trim() === '') return Number.NaN;
	return Number(value);
}

/** `Rate-Limit-Reset` (assumed: epoch ms), `undefined` when it is absent or no finite
 *  number. */
export function rateLimitResetOf(headers: ResponseHeadersLike): number | undefined {
	const resetAtMs = headerNumber(headers, 'Rate-Limit-Reset');
	return Number.isFinite(resetAtMs) ? resetAtMs : undefined;
}

/** The `Rate-Limit*` headers of one response, or `null` when they carry no usable reading
 *  (`Rate-Limit` and `Rate-Limit-Available` must be numbers, the limit positive). Assumed: the
 *  counter is kept per KEY on the server, so the reading covers every process using that
 *  key. */
export function parseTicketmasterRateLimitHeaders(
	headers: ResponseHeadersLike,
	nowMs: number,
): TicketmasterQuotaSnapshot | null {
	const limit = headerNumber(headers, 'Rate-Limit');
	const available = headerNumber(headers, 'Rate-Limit-Available');
	if (!Number.isFinite(limit) || !Number.isFinite(available) || limit <= 0) return null;
	const over = headerNumber(headers, 'Rate-Limit-Over');
	return {
		limit,
		available,
		...(Number.isFinite(over) ? { over } : {}),
		resetAtMs: rateLimitResetOf(headers) ?? 0,
		observedAtMs: nowMs,
	};
}

export interface TicketmasterThrottle {
	kind: TicketmasterRateLimitEvent['kind'];
	errorCode: string | null;
}

/** The error code of an error body: the first non-empty string of the gateway's
 *  `fault.detail.errorcode` and the Discovery API's `errors[0].code`, else `null`. */
export function errorCodeOf(body: unknown): string | null {
	const raw = body as TicketmasterRawFault | null | undefined;
	const errors: unknown = raw?.errors;
	const first = Array.isArray(errors) ? (errors[0] as { code?: unknown } | null | undefined) : undefined;
	for (const code of [raw?.fault?.detail?.errorcode, first?.code] as unknown[]) {
		if (typeof code === 'string' && code !== '') return code;
	}
	return null;
}

/** Which budget a 429 reports, from its error code (`errorCodeOf`): the per-second one
 *  (`…SpikeArrestViolation`) or the day one (`…QuotaViolation`). Matched by suffix: the prefix
 *  is gateway detail. A body without a code, or with another one, is `unknown`. This is
 *  observed gateway behaviour, not a documented contract. */
export function classifyThrottle(body: unknown): TicketmasterThrottle {
	const errorCode = errorCodeOf(body);
	if (errorCode?.endsWith('QuotaViolation') === true) return { kind: 'quota', errorCode };
	if (errorCode?.endsWith('SpikeArrestViolation') === true) return { kind: 'spike', errorCode };
	return { kind: 'unknown', errorCode };
}
