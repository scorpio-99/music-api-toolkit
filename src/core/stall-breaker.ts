import { createClock, remainingMs, type Countdown } from './clock';
import { ConfigError, isNetworkError, isTimeoutError, StalledError } from './errors';

/** The defaults of `createStallBreaker`. */
export const DEFAULT_STALL_FAILURES = 2;
export const DEFAULT_STALL_COOLDOWN_MS = 10_000;

export interface StallBreakerOptions {
	/** Consecutive stalls that open the breaker. A stall is a request that was sent and timed
	 *  out (`TimeoutError` without `queued`) or lost its connection (`NetworkError`); any other
	 *  outcome (an answer of any status, a body that does not parse) closes the count. Default
	 *  `DEFAULT_STALL_FAILURES` (2); a positive integer. */
	failures?: number | undefined;
	/** How long an open breaker refuses, in ms. Default `DEFAULT_STALL_COOLDOWN_MS` (10 000);
	 *  a positive number. Afterwards requests are sent again, and the first one that stalls
	 *  opens the breaker again at once. */
	cooldownMs?: number | undefined;
}

export interface StallBreakerContext {
	/** The module's short name: carried by the errors and prefixing their messages. */
	provider?: string | undefined;
	/** What stalled, for the message (a host, a lane). Default `'the host'`. */
	subject?: string | undefined;
}

/**
 * One request timing out costs its caller the full timeout, and every request queued behind it
 * on the same connection limit costs its own caller the same again: ten reads queued against a
 * host that accepts and never answers fail one timeout apart, minutes after the first. The
 * breaker stops that: after `failures` stalls in a row it refuses (`StalledError`, nothing
 * sent) for `cooldownMs`, so what is queued fails at once and the next request after the
 * cool-down probes the host. A breaker per connection limit (a lane, a client) keeps one
 * stalled host from closing an unrelated one.
 *
 * The trade-off: on a flaky link two timeouts in a row may trip it while the host is fine, and
 * reads fail for the cool-down. Keep `cooldownMs` short; `false` in a module's config switches
 * it off.
 */
export interface StallBreaker {
	/** Throws `StalledError` while the breaker is open; call it before queueing and again
	 *  right before sending. */
	check(): void;
	/** Runs `send` — a request that goes out now — and counts its outcome. */
	observe<T>(send: () => Promise<T>): Promise<T>;
}

/** `true` for a failure that says the host did not answer: a request timeout or a lost
 *  connection. A request that timed out while queued was never sent and says nothing. */
export function isStallError(error: unknown): boolean {
	if (isTimeoutError(error)) return !error.queued;
	return isNetworkError(error);
}

function configError(context: StallBreakerContext | undefined, message: string): ConfigError {
	const provider = context?.provider;
	return new ConfigError(`${provider === undefined ? '' : `${provider}: `}${message}`, { provider });
}

const OPTION_FIELDS: readonly string[] = ['failures', 'cooldownMs'];

/** A breaker with the given options; `false` gives one that never opens. A wrong option is a
 *  `ConfigError` (`stallBreaker.…` in its message, the name modules use for the option). */
export function createStallBreaker(
	options?: StallBreakerOptions | false,
	context?: StallBreakerContext,
): StallBreaker {
	if (options === false) {
		return { check: () => undefined, observe: (send) => send() };
	}
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null || Array.isArray(options)) {
			throw configError(context, '`stallBreaker` must be an object or false.');
		}
		for (const field of Object.keys(options)) {
			if (!OPTION_FIELDS.includes(field)) {
				throw configError(
					context,
					`unknown option \`stallBreaker.${field}\`; the options are ${OPTION_FIELDS.join(', ')}.`,
				);
			}
		}
	}
	const failures = options?.failures === undefined ? DEFAULT_STALL_FAILURES : options.failures;
	if (!Number.isInteger(failures) || failures < 1) {
		throw configError(
			context,
			`\`stallBreaker.failures\` must be a positive integer, got ${String(failures)}.`,
		);
	}
	const cooldownMs = options?.cooldownMs === undefined ? DEFAULT_STALL_COOLDOWN_MS : options.cooldownMs;
	if (typeof cooldownMs !== 'number' || !Number.isFinite(cooldownMs) || cooldownMs <= 0) {
		throw configError(
			context,
			`\`stallBreaker.cooldownMs\` must be a positive number, got ${String(cooldownMs)}.`,
		);
	}
	const provider = context?.provider;
	const subject = context?.subject ?? 'the host';

	const clock = createClock();
	let stalls = 0;
	let open: (Countdown & { cause: unknown }) | undefined;

	function check(): void {
		if (open === undefined) return;
		const left = remainingMs(open, clock.now());
		if (left > 0) {
			throw new StalledError(
				`${provider === undefined ? '' : `${provider}: `}request not sent: ${subject} stalled (${failures} requests in a row timed out or lost their connection); sent again in ${Math.ceil(left)} ms`,
				{ provider, retryAfterMs: Math.ceil(left), cause: open.cause },
			);
		}
		// Half open: the next stall opens it again at once.
		open = undefined;
		stalls = failures - 1;
	}

	async function observe<T>(send: () => Promise<T>): Promise<T> {
		try {
			const value = await send();
			stalls = 0;
			return value;
		} catch (error) {
			if (!isStallError(error)) {
				stalls = 0;
			} else if (++stalls >= failures) {
				stalls = 0;
				open = { at: clock.now(), ms: cooldownMs, cause: error };
			}
			throw error;
		}
	}

	return { check, observe };
}
