import { ConfigError, HttpError } from './errors';
import { sleep } from './timeout';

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
export const DEFAULT_BACKOFF_MAX_MS = 10_000;

export interface BackoffOptions {
	/** First delay; doubles per attempt. Default 500. */
	baseMs?: number;
	/** Ceiling for the base delay AND for a server-named `Retry-After`. Default
	 *  `DEFAULT_BACKOFF_MAX_MS`. */
	maxMs?: number;
	/** Uniform random addition in [0, jitterMs). Default 500. */
	jitterMs?: number;
	/** The source of the jitter, a number in [0, 1) per call. Default `Math.random`. */
	random?: () => number;
}

/** `min(retryAfterMs ?? baseMs * 2^attempt, maxMs) + random() * jitterMs`. `attempt` is the
 *  0-based index of the attempt that just failed.
 *
 *  The cap bounds the WAIT, it does not make an early retry right: a caller that was told to
 *  stay away for longer than `maxMs` gives up instead of sleeping this figure and sending
 *  again (`retryAfterExceeds`; `httpRetryDelay` does so). */
export function backoffDelay(attempt: number, options?: BackoffOptions & { retryAfterMs?: number }): number {
	if (!Number.isInteger(attempt) || attempt < 0) {
		throw new RangeError(`\`attempt\` must be a non-negative integer, got ${String(attempt)}.`);
	}
	const baseMs = finiteNonNegative('baseMs', options?.baseMs ?? 500);
	const maxMs = finiteNonNegative('maxMs', options?.maxMs ?? DEFAULT_BACKOFF_MAX_MS);
	const jitterMs = finiteNonNegative('jitterMs', options?.jitterMs ?? 500);
	const random = options?.random ?? Math.random;
	const retryAfterMs = options?.retryAfterMs;
	if (retryAfterMs !== undefined && (typeof retryAfterMs !== 'number' || Number.isNaN(retryAfterMs))) {
		throw new RangeError(`\`retryAfterMs\` must be a number, got ${String(retryAfterMs)}.`);
	}
	// The cap also bounds the server's figure: a hostile or mistaken header must not park a caller.
	const wait = Math.max(0, Math.min(retryAfterMs ?? baseMs * 2 ** attempt, maxMs));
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

/** `true` when the server asked for a longer pause than `maxMs` (default
 *  `DEFAULT_BACKOFF_MAX_MS`). Such a request is not retried: a retry after the capped delay is
 *  one more request the server has just said it will refuse, counted against the same limit.
 *  The error, with its `retryAfterMs`, goes to the caller instead. */
export function retryAfterExceeds(
	retryAfterMs: number | undefined,
	maxMs: number = DEFAULT_BACKOFF_MAX_MS,
): boolean {
	return retryAfterMs !== undefined && retryAfterMs > maxMs;
}

export interface RetryOptions {
	/** Total attempts, the first included. */
	attempts: number;
	/** The pause before the next attempt, or `null` to give up and rethrow `error` as is.
	 *  `attempt` is the 0-based index of the attempt that just failed. Anything else than
	 *  `null` or a non-negative number (`NaN`, `undefined`, a negative figure) is a mistake in
	 *  the function: `retry` rejects with `RangeError` (the failed attempt's error as its
	 *  `cause`) instead of firing the next attempt at once. */
	delay(this: void, error: unknown, attempt: number): number | null;
}

/** Calls `run` until it resolves, `delay` returns `null`, or `attempts` is used up; then the
 *  LAST error is rethrown unchanged. Holds nothing between attempts: a caller that takes a
 *  limiter slot does so INSIDE `run`, so the slot is free during the pause. Rejects with
 *  `ConfigError` when `attempts` is not a positive integer. */
export async function retry<T>(run: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
	const { attempts } = options;
	if (!Number.isInteger(attempts) || attempts < 1) {
		throw new ConfigError(`\`attempts\` must be a positive integer, got ${String(attempts)}.`);
	}
	for (let attempt = 0; ; attempt++) {
		try {
			return await run(attempt);
		} catch (error) {
			if (attempt + 1 >= attempts) throw error;
			const wait = options.delay(error, attempt);
			if (wait === null) throw error;
			if (typeof wait !== 'number' || Number.isNaN(wait) || wait < 0) {
				throw new RangeError(
					`\`delay\` must return null or a non-negative number, got ${String(wait)}.`,
					{ cause: error },
				);
			}
			if (wait > 0) await sleep(wait);
		}
	}
}

/** 401 is absent on purpose: a pause does not fix a credential; a module with a token hook
 *  handles it once, outside `retry`. */
const RETRY_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

/** The standard `delay`: retries an `HttpError` whose status is 429, 500, 502, 503 or 504,
 *  after `backoffDelay` with its `retryAfterMs`. A `retryAfterMs` above `maxMs` is NOT retried
 *  (`null`): the error surfaces at once, carrying the figure, rather than being followed by a
 *  request sent earlier than the server asked. Everything else, `TimeoutError` and
 *  `NetworkError` included, is not retried either: a dead connection retried holds its limiter
 *  slot once per attempt while the callers behind it wait on the same host. */
export function httpRetryDelay(options?: BackoffOptions): RetryOptions['delay'] {
	return (error, attempt) => {
		if (!(error instanceof HttpError) || !RETRY_STATUSES.has(error.status)) return null;
		if (retryAfterExceeds(error.retryAfterMs, options?.maxMs)) return null;
		return backoffDelay(attempt, { ...options, retryAfterMs: error.retryAfterMs });
	};
}
