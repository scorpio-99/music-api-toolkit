import { createClock, elapsedMs, remainingMs, type Countdown, type Instant } from './clock';
import { assertKnownFields, configFailure } from './config';
import { ConfigError } from './errors';
import { resolvePlace, type QueuePlace } from './queue';
import { MAX_TIMER_MS } from './timeout';
import { armDeadline, createWaitQueue, resolveAgingMs } from './wait-queue';

/** The default `marginMs`: above the one-millisecond resolution of a coarse clock at both ends
 *  of a measurement, with room for the moment between a turn being handed out and the request
 *  leaving. */
export const DEFAULT_RATE_MARGIN_MS = 5;

const OPTION_FIELDS: readonly string[] = ['maxPerWindow', 'windowMs', 'minIntervalMs', 'marginMs', 'agingMs'];

export interface RateLimiterOptions {
	/** At most this many dispatches inside ANY span of `windowMs`, both ends included. Omit for
	 *  spacing only. A positive integer. */
	maxPerWindow?: number | undefined;
	/** Default 1000. A positive number. */
	windowMs?: number | undefined;
	/** Minimum gap between two dispatches, start to start. Default 0 (no spacing). */
	minIntervalMs?: number | undefined;
	/**
	 * Added to `windowMs` and to a positive `minIntervalMs` before either is measured. Default
	 * `DEFAULT_RATE_MARGIN_MS` (5); a non-negative number.
	 *
	 * Without it the budget holds on paper only: a clock that counts whole milliseconds reads a
	 * span up to a millisecond long or short, a timer may fire a millisecond early, and the
	 * request leaves a moment after its turn was handed out. With the margin, the turn that
	 * follows a full window is handed out at least `windowMs + marginMs` after the oldest one in
	 * it, measured again after every wake. `0` gives the bare arithmetic (a turn exactly
	 * `windowMs` after the oldest), which is right only on a clock a test drives itself.
	 */
	marginMs?: number | undefined;
	/** A priority that has waiters and has seen others get a turn ahead of it for this long
	 *  gets the next turn, whatever waits above it. Default `DEFAULT_AGING_MS` (10 000 ms); a
	 *  positive number, or `false` for strict priority. */
	agingMs?: number | false | undefined;
}

export interface RateLimiter {
	/** Resolves when the caller may send ONE request. Call it for real network requests only;
	 *  a cache hit must never wait here. Send at once: the limits are kept between the moments
	 *  the turns are handed out, and a caller that sits on its turn sends outside them.
	 *
	 *  Waiters are served by ascending priority (`place`, or its `priority`; default 0); within
	 *  one priority by the call their `ticket` belongs to (the call this limiter saw first goes
	 *  first), then first come first served; a priority passed over for `agingMs` gets the next
	 *  turn. Rejects while the limiter is blocked, and with the deadline's `TimeoutError` when a
	 *  `deadline` is spent before the turn comes (the waiter is then taken out of the queue). */
	acquire(place?: number | QueuePlace): Promise<void>;
	/** No dispatch for `ms` from now (the longer of this and a pause already in force). */
	pause(ms: number): void;
	/** Until `untilEpochMs`, every waiter already queued and every new `acquire` rejects with
	 *  `error`: the budget is known to be spent, so nothing is sent. Validating the time (not
	 *  absurdly far ahead) is the caller's job; one in the past changes nothing, and so does one
	 *  that ends before a block already in force (that block and its error stay). */
	block(untilEpochMs: number, error: Error): void;
	/** The epoch ms a block lasts until, or 0 when none is in force. */
	blockedUntil(): number;
}

interface Waiter {
	resolve(): void;
	reject(error: Error): void;
}

/** Requires `maxPerWindow` or `minIntervalMs` (else `ConfigError`). Spacing is start to start:
 *  the limiter does not wait for a request to finish, so a stalled one does not hold the turn
 *  behind it. Combine with `createSemaphore(1)` where strictly serial execution is wanted.
 *
 *  The window is a sliding one: no span of `windowMs` holds more than `maxPerWindow` turns,
 *  wherever it starts, on real timers as on driven ones (see `marginMs` for what that takes
 *  and `elapsedMs` for the two cases a clock can still break: a wall clock set forward, and a
 *  monotonic clock coarser than the margin). */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
	if (typeof options !== 'object' || options === null || Array.isArray(options)) {
		throw new ConfigError('the rate limiter options must be an object.');
	}
	assertKnownFields(configFailure(), '', options, OPTION_FIELDS);
	const { maxPerWindow } = options;
	// `null` is not "left out": only a missing value takes the default.
	const windowMs = options.windowMs === undefined ? 1000 : options.windowMs;
	const minIntervalMs = options.minIntervalMs === undefined ? 0 : options.minIntervalMs;
	if (maxPerWindow !== undefined && (!Number.isInteger(maxPerWindow) || maxPerWindow < 1)) {
		throw new ConfigError(`\`maxPerWindow\` must be a positive integer, got ${String(maxPerWindow)}.`);
	}
	if (!(windowMs > 0) || !Number.isFinite(windowMs)) {
		throw new ConfigError(`\`windowMs\` must be a positive number, got ${String(windowMs)}.`);
	}
	if (!(minIntervalMs >= 0) || !Number.isFinite(minIntervalMs)) {
		throw new ConfigError(
			`\`minIntervalMs\` must be a non-negative number, got ${String(minIntervalMs)}.`,
		);
	}
	const marginMs = options.marginMs === undefined ? DEFAULT_RATE_MARGIN_MS : options.marginMs;
	if (!(marginMs >= 0) || !Number.isFinite(marginMs)) {
		throw new ConfigError(`\`marginMs\` must be a non-negative number, got ${String(marginMs)}.`);
	}
	if (maxPerWindow === undefined && minIntervalMs === 0) {
		throw new ConfigError('A rate limiter needs `maxPerWindow` or a positive `minIntervalMs`.');
	}
	const agingMs = resolveAgingMs(options.agingMs, '');

	// Spacing, window, pause and block are all measured as time PASSED since a reading of the
	// clock (see `elapsedMs`), never as a comparison with a stored wall-clock time: a system
	// clock set back would otherwise stretch each of them by the size of the jump.
	const clock = createClock();
	/** What a dispatch must be older than to leave the window, and what two must be apart. */
	const guardedWindowMs = windowMs + marginMs;
	const guardedIntervalMs = minIntervalMs > 0 ? minIntervalMs + marginMs : 0;
	const queue = createWaitQueue<Waiter>(agingMs);
	/** Dispatch times still inside the window, oldest first. Only kept with `maxPerWindow`. */
	const dispatched: Instant[] = [];
	let lastDispatch: Instant | undefined;
	let paused: Countdown | undefined;
	let blocked: (Countdown & { error: Error }) | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	/** How long until the next dispatch may happen: whichever of pause, spacing and window
	 *  clears last. The window counts only while it is full. */
	function waitAt(now: Instant): number {
		let wait = remainingMs(paused, now);
		if (lastDispatch !== undefined) {
			wait = Math.max(wait, guardedIntervalMs - elapsedMs(lastDispatch, now));
		}
		if (maxPerWindow !== undefined) {
			while (dispatched.length > 0 && elapsedMs(dispatched[0] as Instant, now) >= guardedWindowMs) {
				dispatched.shift();
			}
			if (dispatched.length >= maxPerWindow) {
				wait = Math.max(wait, guardedWindowMs - elapsedMs(dispatched[0] as Instant, now));
			}
		}
		return wait;
	}

	// ONE pump with ONE timer hands out the turns in queue order. Callers that each read the
	// last dispatch time and sleep on their own all compute the same wait and fire together;
	// callers that re-poll let chance decide who goes next, and a foreground read starves.
	function pump(): void {
		if (timer !== undefined) return;
		while (queue.size > 0) {
			const now = clock.now();
			const wait = waitAt(now);
			if (wait > 0) {
				// The wait is computed afresh on every wake, so a timer cut to the platform's
				// longest, or one that fires a moment early, only leads to another one: a turn
				// is handed out on a reading of the clock, never on the word of a timer.
				timer = setTimeout(
					() => {
						timer = undefined;
						pump();
					},
					Math.min(Math.ceil(wait), MAX_TIMER_MS),
				);
				return;
			}
			const next = queue.shift(now) as Waiter;
			lastDispatch = now;
			if (maxPerWindow !== undefined) dispatched.push(now);
			next.resolve();
		}
	}

	function stopTimer(): void {
		if (timer === undefined) return;
		clearTimeout(timer);
		timer = undefined;
	}

	function blockedUntil(): number {
		const now = clock.now();
		const left = remainingMs(blocked, now);
		return left > 0 ? Math.ceil(now.wall + left) : 0;
	}

	function acquire(place?: number | QueuePlace): Promise<void> {
		const { priority, ticket, deadline } = resolvePlace(place);
		if (blocked !== undefined && remainingMs(blocked, clock.now()) > 0) {
			return Promise.reject(blocked.error);
		}
		if (deadline !== undefined && !(deadline.remainingMs() > 0)) return Promise.reject(deadline.error());
		return new Promise<void>((resolve, reject) => {
			let disarm: (() => void) | undefined;
			const entry = queue.push(
				{
					resolve() {
						disarm?.();
						resolve();
					},
					reject(error) {
						disarm?.();
						reject(error);
					},
				},
				priority,
				ticket,
			);
			if (deadline !== undefined) {
				disarm = armDeadline(queue, entry, deadline, () => {
					reject(deadline.error());
					// No timer outlives the last waiter.
					if (queue.size === 0) stopTimer();
				});
			}
			pump();
		});
	}

	function pause(ms: number): void {
		if (!(ms > 0)) return;
		const now = clock.now();
		if (ms > remainingMs(paused, now)) paused = { at: now, ms };
		// Re-armed for the new mark, so one timer of the right length is pending instead of a
		// short one that fires only to find the pause still in force.
		stopTimer();
		pump();
	}

	function block(untilEpochMs: number, error: Error): void {
		const now = clock.now();
		const ms = untilEpochMs - now.wall;
		if (!(ms > 0)) return;
		// A second refusal that names an earlier end (or falls back to a default) must not cut
		// short what the first one established.
		if (blocked === undefined || ms > remainingMs(blocked, now)) blocked = { at: now, ms, error };
		stopTimer();
		for (const waiter of queue.drain()) waiter.reject(blocked.error);
	}

	return { acquire, pause, block, blockedUntil };
}
