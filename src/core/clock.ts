/** One reading of both clocks. */
export interface Instant {
	/** `Date.now()`: follows the calendar, so it can be set back or forward under a running
	 *  process. */
	wall: number;
	/** A clock that only moves forward. Its zero is arbitrary: compare two readings of ONE
	 *  clock, never a reading with an epoch time. */
	mono: number;
}

export interface Clock {
	now(): Instant;
}

/**
 * The time source of the limiters. A wait measured on the wall clock alone grows by the size
 * of the jump when that clock is set back; a wait measured on the monotonic clock alone
 * overstays on a platform whose monotonic clock stops while the device sleeps. Waits are
 * therefore measured with `elapsedMs`, which reads both.
 *
 * Where the runtime has no `performance.now()`, the forward movement of the wall clock is
 * accumulated instead, which still never runs backwards.
 */
export function createClock(): Clock {
	const source = typeof performance !== 'undefined' && typeof performance.now === 'function';
	let lastWall = Date.now();
	let accumulated = 0;
	return {
		now(): Instant {
			const wall = Date.now();
			if (source) return { wall, mono: (performance as { now(): number }).now() };
			if (wall > lastWall) accumulated += wall - lastWall;
			lastWall = wall;
			return { wall, mono: accumulated };
		},
	};
}

/** Time passed between two readings of one clock: the LARGER of the two clocks' figures. A
 *  wall clock set back cannot extend a wait (the monotonic figure stands), and time a device
 *  spent asleep counts (the wall figure stands). A wall clock set forward ends a wait early. */
export function elapsedMs(since: Instant, now: Instant): number {
	return Math.max(now.wall - since.wall, now.mono - since.mono);
}

/** A duration that started at `at`. */
export interface Countdown {
	at: Instant;
	ms: number;
}

/** What is left of `countdown` at `now`; zero or less once it is over, 0 for none. */
export function remainingMs(countdown: Countdown | undefined, now: Instant): number {
	return countdown === undefined ? 0 : countdown.ms - elapsedMs(countdown.at, now);
}
