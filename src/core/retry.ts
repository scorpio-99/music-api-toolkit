/** Seconds as `Retry-After` writes them, in ms; `null` for text that is number-shaped but
 *  not a usable figure, `undefined` for text that is not number-shaped at all. */
function secondsToMs(text: string): number | null | undefined {
	// Anything number-shaped is decided here: `Date.parse` reads a bare "-1" or "3" as a year.
	if (!/^[+-]?[\d.]+$/.test(text)) return undefined;
	if (!/^\d+(\.\d+)?$/.test(text)) return null;
	// A figure too large for a number stays a (very long) finite pause: `Infinity` would
	// reach error fields and messages, and it does not survive JSON.
	const ms = Math.min(Math.round(Number(text) * 1000), Number.MAX_SAFE_INTEGER);
	return ms > 0 ? ms : null;
}

/** `Retry-After` in ms: delta-seconds (fractions accepted) or an HTTP-date relative to `now`.
 *  `undefined` for a missing, unparsable, zero or negative value. A header sent twice arrives
 *  joined with a comma; the first value counts. The result is finite (at most
 *  `Number.MAX_SAFE_INTEGER`) but otherwise NOT bounded: a caller that sleeps or blocks on it
 *  caps it first (see `retryAfterExceeds`). */
export function parseRetryAfter(
	value: string | null | undefined,
	now: number = Date.now(),
): number | undefined {
	if (value === null || value === undefined) return undefined;
	const text = value.trim();
	if (text === '') return undefined;
	const seconds = secondsToMs((text.split(',')[0] as string).trim());
	if (seconds !== undefined) return seconds ?? undefined;
	// An HTTP-date carries a comma of its own, so a joined pair is cut after the first zone.
	const zone = text.indexOf('GMT');
	const at = Date.parse(zone === -1 ? text : text.slice(0, zone + 3));
	if (!Number.isFinite(at)) return undefined;
	const ms = at - now;
	return ms > 0 ? ms : undefined;
}

/** The default ceiling of a back-off delay. */
export const DEFAULT_BACKOFF_MAX_DELAY_MS = 10_000;

export interface BackoffOptions {
	/** First delay; doubles per attempt. Default 500. */
	baseDelayMs?: number | undefined;
	/** Ceiling for the doubled delay AND for a server-named `Retry-After`. Default
	 *  `DEFAULT_BACKOFF_MAX_DELAY_MS`. */
	maxDelayMs?: number | undefined;
	/** Uniform random addition in [0, jitterMs). Default 500. */
	jitterMs?: number | undefined;
	/** The source of the jitter, a number in [0, 1) per call. Default `Math.random`. */
	random?: (() => number) | undefined;
	/** The pause the server named (`Retry-After`, in ms): it replaces the doubled delay, still
	 *  under `maxDelayMs`. */
	retryAfterMs?: number | undefined;
}

/** `min(retryAfterMs ?? baseDelayMs * 2^attempt, maxDelayMs) + random() * jitterMs`, in ms.
 *  `attempt` is the 0-based index of the attempt that just failed. A bad `attempt` or option
 *  (NaN, negative, endless) is a `RangeError`: it would make every attempt follow the last one
 *  at once, or never. Two exceptions: a negative `retryAfterMs` counts as 0 and an endless one
 *  as `maxDelayMs`, and a `random` that answers anything outside [0, 1) adds no jitter.
 *
 *  The cap bounds the WAIT, it does not make an early retry right: a caller that was told to
 *  stay away for longer than `maxDelayMs` gives up instead of sleeping this figure and sending
 *  again (`retryAfterExceeds`). */
export function backoffDelay(attempt: number, options?: BackoffOptions): number {
	if (!Number.isInteger(attempt) || attempt < 0) {
		throw new RangeError(`\`attempt\` must be a non-negative integer, got ${String(attempt)}.`);
	}
	const baseDelayMs = finiteNonNegative('baseDelayMs', options?.baseDelayMs ?? 500);
	const maxDelayMs = finiteNonNegative('maxDelayMs', options?.maxDelayMs ?? DEFAULT_BACKOFF_MAX_DELAY_MS);
	const jitterMs = finiteNonNegative('jitterMs', options?.jitterMs ?? 500);
	const random = options?.random ?? Math.random;
	const retryAfterMs = options?.retryAfterMs;
	if (retryAfterMs !== undefined && (typeof retryAfterMs !== 'number' || Number.isNaN(retryAfterMs))) {
		throw new RangeError(`\`retryAfterMs\` must be a number, got ${String(retryAfterMs)}.`);
	}
	// The cap also bounds the server's figure: a hostile or mistaken header must not park a caller.
	const wait = Math.max(0, Math.min(retryAfterMs ?? baseDelayMs * 2 ** attempt, maxDelayMs));
	// A `random` outside [0, 1) adds no jitter rather than a negative or endless one.
	const draw = random();
	const jitter = typeof draw === 'number' && draw >= 0 && draw < 1 ? draw * jitterMs : 0;
	return wait + jitter;
}

/** An option of the back-off arithmetic: `NaN`, a negative or an endless figure would make
 *  every attempt follow the last one at once, or never. */
function finiteNonNegative(name: string, value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw new RangeError(`\`${name}\` must be a non-negative finite number, got ${String(value)}.`);
	}
	return value;
}

/** `true` when the server asked for a longer pause than `maxDelayMs` (default
 *  `DEFAULT_BACKOFF_MAX_DELAY_MS`). Such a request is not retried: a retry after the capped
 *  delay is one more request the server has just said it will refuse, counted against the same
 *  limit. The error, with its `retryAfterMs`, goes to the caller instead. */
export function retryAfterExceeds(
	retryAfterMs: number | undefined,
	maxDelayMs: number = DEFAULT_BACKOFF_MAX_DELAY_MS,
): boolean {
	return retryAfterMs !== undefined && retryAfterMs > maxDelayMs;
}
