import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClock, createRateLimiter, elapsedMs, remainingMs } from '../../src/core/internal';

afterEach(() => {
	vi.useRealTimers();
});

describe('clock', () => {
	it('elapsedMs reads the monotonic figure unless the wall clock is more than 50 ms ahead of it', () => {
		const since = { wall: 1_000_000, mono: 500 };
		// The two clocks disagree while both run: the monotonic figure stands.
		expect(elapsedMs(since, { wall: 1_000_101, mono: 600 })).toBe(100);
		expect(elapsedMs(since, { wall: 1_000_150, mono: 600 })).toBe(100);
		// The wall clock jumped forward (set, or a device that slept): its figure counts.
		expect(elapsedMs(since, { wall: 1_000_151, mono: 600 })).toBe(151);
		// Set back: the wait is never extended by the jump.
		expect(elapsedMs(since, { wall: 900_000, mono: 600 })).toBe(100);
	});

	it('remainingMs counts a countdown down on both clocks and is 0 without one', () => {
		const at = { wall: 2_000_000, mono: 10 };
		expect(remainingMs(undefined, at)).toBe(0);
		expect(remainingMs({ at, ms: 300 }, { wall: 2_000_100, mono: 110 })).toBe(200);
		expect(remainingMs({ at, ms: 300 }, { wall: 2_000_400, mono: 410 })).toBe(-100);
	});

	it('createClock reads both clocks; its monotonic figure never runs backwards', () => {
		vi.useFakeTimers();
		vi.setSystemTime(5_000_000);
		const clock = createClock();
		const first = clock.now();
		expect(first.wall).toBe(5_000_000);
		vi.setSystemTime(4_000_000);
		const second = clock.now();
		expect(second.wall).toBe(4_000_000);
		expect(second.mono).toBeGreaterThanOrEqual(first.mono);
	});

	it('a wall clock a few ms ahead does not shorten a limiter wait', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		const limiter = createRateLimiter({ minIntervalMs: 1_000, marginMs: 0 });
		const granted: number[] = [];
		const record = (): void => void granted.push(performance.now());
		await limiter.acquire().then(record);
		// The wall clock is slewed 30 ms ahead of the monotonic one; nothing else moved.
		vi.setSystemTime(Date.now() + 30);
		void limiter.acquire().then(record);
		await vi.advanceTimersByTimeAsync(969);
		expect(granted).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(31);
		expect(granted).toHaveLength(2);
		expect((granted[1] as number) - (granted[0] as number)).toBe(1_000);
	});
});
