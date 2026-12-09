import { ConfigError } from './errors';

export interface RateLimiterOptions {
	/** At most this many dispatches inside any `windowMs`. Omit for spacing only. */
	maxPerWindow?: number;
	/** Default 1000. */
	windowMs?: number;
	/** Minimum gap between two dispatches, start to start. Default 0. */
	minSpacingMs?: number;
}

export interface RateLimiter {
	/** Resolves when the caller may send ONE request. Call it for real network requests only;
	 *  a cache hit must never wait here. Waiters are served by ascending `priority` (default 0),
	 *  first come first served within one. Rejects while the limiter is blocked. */
	acquire(priority?: number): Promise<void>;
	/** No dispatch for `ms` from now (the longer of this and a pause already in force). */
	pause(ms: number): void;
	/** Until `untilEpochMs`, every waiter already queued and every new `acquire` rejects with
	 *  `error`: the budget is known to be spent, so nothing is sent. Validating the time (not
	 *  absurdly far ahead) is the caller's job; one in the past changes nothing. */
	block(untilEpochMs: number, error: Error): void;
	/** The epoch ms a block lasts until, or 0 when none is in force. */
	blockedUntil(): number;
}

interface Waiter {
	priority: number;
	resolve(): void;
	reject(error: Error): void;
}

/** Requires `maxPerWindow` or `minSpacingMs` (else `ConfigError`). Spacing is start to start:
 *  the limiter does not wait for a request to finish, so a stalled one does not hold the turn
 *  behind it. Combine with `createSemaphore(1)` where strictly serial execution is wanted. */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
	const { maxPerWindow } = options;
	const windowMs = options.windowMs ?? 1000;
	const minSpacingMs = options.minSpacingMs ?? 0;
	if (maxPerWindow !== undefined && (!Number.isInteger(maxPerWindow) || maxPerWindow < 1)) {
		throw new ConfigError(`\`maxPerWindow\` must be a positive integer, got ${String(maxPerWindow)}.`);
	}
	if (!(windowMs > 0) || !Number.isFinite(windowMs)) {
		throw new ConfigError(`\`windowMs\` must be a positive number, got ${String(windowMs)}.`);
	}
	if (!(minSpacingMs >= 0) || !Number.isFinite(minSpacingMs)) {
		throw new ConfigError(`\`minSpacingMs\` must be a non-negative number, got ${String(minSpacingMs)}.`);
	}
	if (maxPerWindow === undefined && minSpacingMs === 0) {
		throw new ConfigError('A rate limiter needs `maxPerWindow` or a positive `minSpacingMs`.');
	}

	/** Sorted by priority, arrival order within one. */
	const queue: Waiter[] = [];
	/** Dispatch times still inside the window, oldest first. Only kept with `maxPerWindow`. */
	const dispatched: number[] = [];
	let lastDispatch = Number.NEGATIVE_INFINITY;
	let pausedUntil = 0;
	let blockUntil = 0;
	let blockError: Error | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	/** The earliest time the next dispatch may happen: whichever of pause, spacing and window
	 *  clears last. The window counts only while it is full. */
	function readyAt(now: number): number {
		let at = Math.max(pausedUntil, lastDispatch + minSpacingMs);
		if (maxPerWindow !== undefined) {
			while (dispatched.length > 0 && (dispatched[0] as number) <= now - windowMs) dispatched.shift();
			if (dispatched.length >= maxPerWindow) at = Math.max(at, (dispatched[0] as number) + windowMs);
		}
		return at;
	}

	// ONE pump with ONE timer hands out the turns in queue order. Callers that each read the
	// last dispatch time and sleep on their own all compute the same wait and fire together;
	// callers that re-poll let chance decide who goes next, and a foreground read starves.
	function pump(): void {
		if (timer !== undefined) return;
		while (queue.length > 0) {
			const now = Date.now();
			const wait = readyAt(now) - now;
			if (wait > 0) {
				timer = setTimeout(() => {
					timer = undefined;
					pump();
				}, wait);
				return;
			}
			const next = queue.shift() as Waiter;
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
		return Date.now() < blockUntil ? blockUntil : 0;
	}

	function acquire(priority = 0): Promise<void> {
		if (blockedUntil() !== 0 && blockError !== undefined) return Promise.reject(blockError);
		return new Promise<void>((resolve, reject) => {
			let index = queue.length;
			while (index > 0 && (queue[index - 1] as Waiter).priority > priority) index--;
			queue.splice(index, 0, { priority, resolve, reject });
			pump();
		});
	}

	function pause(ms: number): void {
		if (!(ms > 0)) return;
		pausedUntil = Math.max(pausedUntil, Date.now() + ms);
		// Re-armed for the new mark, so one timer of the right length is pending instead of a
		// short one that fires only to find the pause still in force.
		stopTimer();
		pump();
	}

	function block(untilEpochMs: number, error: Error): void {
		if (!(untilEpochMs > Date.now())) return;
		blockUntil = untilEpochMs;
		blockError = error;
		stopTimer();
		for (const waiter of queue.splice(0)) waiter.reject(error);
	}

	return { acquire, pause, block, blockedUntil };
}
