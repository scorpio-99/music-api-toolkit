import { TimeoutError } from './errors';
import type { PlatformAbortSignal } from './fetch';

/** Default per-request budget. A runtime's fetch may have no timeout of its own: a stalled
 *  connection then holds its caller, and the limiter slot it occupies, for a minute or more. */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** The longest delay a platform timer takes: a larger one overflows the 32-bit field and
 *  fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Resolves after `ms`, however long: a delay above `MAX_TIMER_MS` is waited out in parts.
 *  `NaN`, zero and a negative `ms` resolve on the next macrotask. */
export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		function arm(left: number): void {
			if (left > MAX_TIMER_MS) setTimeout(() => arm(left - MAX_TIMER_MS), MAX_TIMER_MS);
			else setTimeout(resolve, left > 0 ? left : 0);
		}
		arm(ms);
	});
}

/**
 * Runs `run` with an abort signal and a deadline. At the deadline the signal aborts AND the
 * returned promise rejects with `TimeoutError`, whether or not `run` honours the signal. The
 * timer is cleared as soon as `run` settles, so a fast answer leaves nothing pending.
 *
 * `run` should cover the request and its body read: a fetch resolves on the response headers,
 * and a slow-drip body is the stall that otherwise never ends. It also fits around any other
 * call that may never settle (a token supplier): a `run` that throws synchronously rejects.
 *
 * `timeoutMs` must be a positive number (otherwise the promise rejects with `RangeError` and
 * `run` is not called): `NaN`, `0` or a negative budget would abort every request the moment it is sent. A
 * budget above `MAX_TIMER_MS` (`Infinity` included) is cut to it, which is no deadline in
 * practice.
 */
export function withTimeout<T>(
	timeoutMs: number,
	run: (signal: PlatformAbortSignal) => Promise<T>,
	options?: { provider?: string },
): Promise<T> {
	if (typeof timeoutMs !== 'number' || !(timeoutMs > 0)) {
		const label = options?.provider === undefined ? '' : `${options.provider}: `;
		return Promise.reject(
			new RangeError(`${label}\`timeoutMs\` must be a positive number, got ${String(timeoutMs)}.`),
		);
	}
	// One mechanism on every runtime: `AbortSignal.timeout` is missing on some mobile runtimes
	// and is not driven by fake timers.
	const controller = new AbortController();
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() => {
				// Rejected before the abort: the work's own abort rejection must not be the one
				// the caller sees.
				const label = options?.provider === undefined ? '' : `${options.provider}: `;
				reject(
					new TimeoutError(`${label}no complete answer within ${timeoutMs} ms`, {
						timeoutMs,
						provider: options?.provider,
					}),
				);
				controller.abort();
			},
			Math.min(timeoutMs, MAX_TIMER_MS),
		);

		let work: Promise<T>;
		try {
			work = run(controller.signal);
		} catch (error) {
			clearTimeout(timer);
			reject(error);
			return;
		}
		// Both handlers stay attached after the deadline, so a late rejection of the abandoned
		// work is handled and never surfaces as an unhandled rejection.
		work.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}
