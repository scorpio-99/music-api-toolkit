import { ConfigError, HttpError } from './errors';
import { sleep } from './timeout';

/** `Retry-After` in ms: delta-seconds (fractions accepted) or an HTTP-date relative to `now`.
 *  `undefined` for a missing, unparsable, zero or negative value. */
export function parseRetryAfter(
	value: string | null | undefined,
	now: number = Date.now(),
): number | undefined {
	if (value === null || value === undefined) return undefined;
	const text = value.trim();
	if (text === '') return undefined;
	// Anything number-shaped is decided here: `Date.parse` reads a bare "-1" or "3" as a year.
	if (/^[+-]?[\d.]+$/.test(text)) {
		if (!/^\d+(\.\d+)?$/.test(text)) return undefined;
		const ms = Math.round(Number(text) * 1000);
		return ms > 0 ? ms : undefined;
	}
	const at = Date.parse(text);
	if (!Number.isFinite(at)) return undefined;
	const ms = at - now;
	return ms > 0 ? ms : undefined;
}

export interface BackoffOptions {
	/** First delay; doubles per attempt. Default 500. */
	baseMs?: number;
	/** Ceiling for the base delay AND for a server-named `Retry-After`. Default 10_000. */
	maxMs?: number;
	/** Uniform random addition in [0, jitterMs). Default 500. */
	jitterMs?: number;
}

/** `min(retryAfterMs ?? baseMs * 2^attempt, maxMs) + random * jitterMs`. `attempt` is the
 *  0-based index of the attempt that just failed. */
export function backoffDelay(attempt: number, options?: BackoffOptions & { retryAfterMs?: number }): number {
	const baseMs = options?.baseMs ?? 500;
	const maxMs = options?.maxMs ?? 10_000;
	const jitterMs = options?.jitterMs ?? 500;
	// The cap also bounds the server's figure: a hostile or mistaken header must not park a caller.
	const wait = Math.min(options?.retryAfterMs ?? baseMs * 2 ** attempt, maxMs);
	return wait + Math.random() * jitterMs;
}

export interface RetryOptions {
	/** Total attempts, the first included. */
	attempts: number;
	/** The pause before the next attempt, or `null` to give up and rethrow `error` as is.
	 *  `attempt` is the 0-based index of the attempt that just failed. */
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
			if (wait > 0) await sleep(wait);
		}
	}
}

/** 401 is absent on purpose: a pause does not fix a credential; a module with a token hook
 *  handles it once, outside `retry`. */
const RETRY_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

/** The standard `delay`: retries an `HttpError` whose status is 429, 500, 502, 503 or 504,
 *  after `backoffDelay` (its `retryAfterMs` honoured, capped at `maxMs`). Everything else,
 *  `TimeoutError` and `NetworkError` included, is not retried: a dead connection retried holds
 *  its limiter slot once per attempt while the callers behind it wait on the same host. */
export function httpRetryDelay(options?: BackoffOptions): RetryOptions['delay'] {
	return (error, attempt) => {
		if (!(error instanceof HttpError) || !RETRY_STATUSES.has(error.status)) return null;
		return backoffDelay(attempt, { ...options, retryAfterMs: error.retryAfterMs });
	};
}
