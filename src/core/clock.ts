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
 * overstays on a platform whose monotonic clock stops while the device sleeps; a wait
 * measured on whichever is larger ends up to a millisecond early, because the wall clock counts
 * whole milliseconds. Waits are therefore measured with `elapsedMs`, which reads both.
 *
 * Where the runtime has no `performance.now()`, the forward movement of the wall clock is
 * accumulated instead, which still never runs backwards.
 */
export function createClock(): Clock {
	const hasMonotonic = typeof performance !== 'undefined' && typeof performance.now === 'function';
	let lastWall = Date.now();
	let accumulated = 0;
	return {
		now(): Instant {
			const wall = Date.now();
			if (hasMonotonic) return { wall, mono: (performance as { now(): number }).now() };
			if (wall > lastWall) accumulated += wall - lastWall;
			lastWall = wall;
			return { wall, mono: accumulated };
		},
	};
}

/** A wall figure this far ahead of the monotonic one is a clock that was set or a device that
 *  slept. Anything less is the two clocks disagreeing while both run: `Date.now()` counts whole
 *  milliseconds, so the difference of two readings is up to a millisecond more than the time
 *  that passed, and a wall clock being slewed towards a time server runs fast by a fraction of
 *  a percent. */
const WALL_JUMP_MS = 50;

/** Time passed between two readings of one clock: the monotonic figure, unless the wall figure
 *  is ahead of it by more than `WALL_JUMP_MS`, in which case the wall figure. A wall clock set
 *  back cannot extend a wait (the monotonic figure stands), and time a device spent asleep
 *  counts (the wall figure stands). A wall clock set forward ends a wait early. While neither
 *  happens the result is never more than the time really passed, to the resolution of the
 *  monotonic clock; a limiter adds a margin of its own for that resolution. */
export function elapsedMs(since: Instant, now: Instant): number {
	const mono = now.mono - since.mono;
	const wall = now.wall - since.wall;
	return wall - mono > WALL_JUMP_MS ? wall : mono;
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
