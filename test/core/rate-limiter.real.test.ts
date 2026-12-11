import { describe, expect, it } from 'vitest';
import { createRateLimiter, type RateLimiterOptions } from '../../src/core/index';

// REAL timers and the real clocks: a driven clock is exact, so it cannot show a window that
// ends a millisecond early, a timer that fires early or a clock that counts whole
// milliseconds. Each case states its budget in real time and reads it back from the moments
// the turns were taken.

interface Stamp {
	/** `performance.now()`, the clock a server's own counter resembles most. */
	mono: number;
	/** `Date.now()`: whole milliseconds. */
	wall: number;
}

/** Takes `count` turns, all queued in one tick, and records when each was handed out. */
async function takeTurns(options: RateLimiterOptions, count: number): Promise<Stamp[]> {
	const limiter = createRateLimiter(options);
	const stamps: Stamp[] = [];
	await Promise.all(
		Array.from({ length: count }, () =>
			limiter.acquire().then(() => {
				stamps.push({ mono: performance.now(), wall: Date.now() });
			}),
		),
	);
	return stamps;
}

/** The most turns inside any closed span of `windowMs`, read on one clock. */
function busiestWindow(times: readonly number[], windowMs: number): number {
	let most = 0;
	for (let first = 0; first < times.length; first++) {
		let last = first;
		while (
			last + 1 < times.length &&
			(times[last + 1] as number) - (times[first] as number) <= windowMs
		) {
			last++;
		}
		most = Math.max(most, last - first + 1);
	}
	return most;
}

function smallestGap(times: readonly number[]): number {
	let smallest = Infinity;
	for (let index = 1; index < times.length; index++) {
		smallest = Math.min(smallest, (times[index] as number) - (times[index - 1] as number));
	}
	return smallest;
}

/** Runs `run` at several phases of the millisecond: the early end shows only where the first
 *  turn falls late in a wall-clock millisecond. */
async function atPhases<T>(phases: number, run: () => Promise<T>): Promise<T[]> {
	return Promise.all(
		Array.from({ length: phases }, async (_, phase) => {
			await new Promise<void>((resolve) => setTimeout(resolve, phase * 7.3));
			return run();
		}),
	);
}

describe('rate limiter on real timers', () => {
	it('hands out at most 4 turns in ANY 200 ms, over 40 turns at 12 clock phases', async () => {
		const runs = await atPhases(12, () => takeTurns({ maxPerWindow: 4, windowMs: 200 }, 40));
		for (const stamps of runs) {
			expect(stamps).toHaveLength(40);
			expect(
				busiestWindow(
					stamps.map((stamp) => stamp.mono),
					200,
				),
			).toBeLessThanOrEqual(4);
			expect(
				busiestWindow(
					stamps.map((stamp) => stamp.wall),
					200,
				),
			).toBeLessThanOrEqual(4);
			// Stated directly: the turn that follows a full window is more than one window
			// after the oldest turn in it.
			for (let index = 4; index < stamps.length; index++) {
				const span = (stamps[index] as Stamp).mono - (stamps[index - 4] as Stamp).mono;
				expect(span).toBeGreaterThan(200);
			}
		}
	}, 20_000);

	it('keeps a one-per-gap spacing (the MusicBrainz shape: spacing only, one caller at a time)', async () => {
		const runs = await atPhases(12, () => takeTurns({ minIntervalMs: 100 }, 12));
		for (const stamps of runs) {
			expect(smallestGap(stamps.map((stamp) => stamp.mono))).toBeGreaterThan(100);
			expect(smallestGap(stamps.map((stamp) => stamp.wall))).toBeGreaterThanOrEqual(100);
			expect(
				busiestWindow(
					stamps.map((stamp) => stamp.mono),
					100,
				),
			).toBe(1);
		}
	}, 20_000);

	it('keeps window and spacing together (the Ticketmaster shape: N per window, spaced)', async () => {
		const runs = await atPhases(12, () =>
			takeTurns({ maxPerWindow: 4, windowMs: 200, minIntervalMs: 20 }, 40),
		);
		for (const stamps of runs) {
			const mono = stamps.map((stamp) => stamp.mono);
			expect(busiestWindow(mono, 200)).toBeLessThanOrEqual(4);
			expect(
				busiestWindow(
					stamps.map((stamp) => stamp.wall),
					200,
				),
			).toBeLessThanOrEqual(4);
			expect(smallestGap(mono)).toBeGreaterThan(20);
		}
	}, 20_000);

	it('holds across limiters stacked like the Wikimedia gate: a pacer per lane, then the shared budget', async () => {
		// Three lanes, each with its own spacing, all taking their last turn from ONE window
		// budget: what is counted is the moment that last turn is handed out.
		const shared = createRateLimiter({ maxPerWindow: 4, windowMs: 200 });
		const stamps: number[] = [];
		await Promise.all(
			Array.from({ length: 3 }, async () => {
				const pacer = createRateLimiter({ minIntervalMs: 50 });
				await Promise.all(
					Array.from({ length: 14 }, async () => {
						await pacer.acquire();
						await shared.acquire();
						stamps.push(performance.now());
					}),
				);
			}),
		);
		stamps.sort((a, b) => a - b);
		expect(stamps).toHaveLength(42);
		expect(busiestWindow(stamps, 200)).toBeLessThanOrEqual(4);
	}, 20_000);

	it('does not pay for the guarantee with more than the margin per window', async () => {
		const started = performance.now();
		const stamps = await takeTurns({ maxPerWindow: 4, windowMs: 200 }, 20);
		// Five windows' worth of turns need four waits of 205 ms; timers add their own lateness.
		expect((stamps[19] as Stamp).mono - started).toBeLessThan(4 * 205 + 150);
	}, 20_000);
});
