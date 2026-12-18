import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	DEFAULT_RATE_MARGIN_MS,
	MAX_TIMER_MS,
	RateLimitError,
	createRateLimiter,
	type RateLimiter,
} from '../../src/core/internal';
import { expectPlatformTimers } from './helpers';

/** The margin every spacing and window carries by default. */
const M = DEFAULT_RATE_MARGIN_MS;

/** Queues `count` acquires in one tick and records when each is granted. */
function acquireAll(limiter: RateLimiter, count: number, priority?: number): number[] {
	const granted: number[] = [];
	for (let index = 0; index < count; index++) {
		void limiter.acquire(priority).then(() => granted.push(Date.now()));
	}
	return granted;
}

describe('rate limiter', () => {
	beforeEach(() => {
		expectPlatformTimers();
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
	});
	afterEach(() => {
		// Spies on a driven timer go first: restored after the driven clock, they would put its
		// functions back on `globalThis`.
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it('the default margin is 5 ms on every spacing and every window', async () => {
		expect(DEFAULT_RATE_MARGIN_MS).toBe(5);
		const spaced = acquireAll(createRateLimiter({ minIntervalMs: 100 }), 2);
		const windowed = acquireAll(createRateLimiter({ maxPerWindow: 1, windowMs: 1000 }), 2);
		await vi.advanceTimersByTimeAsync(2000);
		expect(spaced.map((at) => at - 1_000_000)).toEqual([0, 105]);
		expect(windowed.map((at) => at - 1_000_000)).toEqual([0, 1005]);
	});

	it('keeps the minimum gap between dispatches', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 5, windowMs: 1000, minIntervalMs: 250 });
		const granted = acquireAll(limiter, 6);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(granted).toHaveLength(6);
		for (let index = 1; index < granted.length; index++) {
			expect((granted[index] as number) - (granted[index - 1] as number)).toBeGreaterThan(250);
		}
		// Each gap is the spacing plus the margin; the window (1000 + M after the first turn)
		// has opened by the time the spacing lets the sixth turn through.
		const gap = 250 + M;
		expect(granted.map((at) => at - 1_000_000)).toEqual([0, gap, 2 * gap, 3 * gap, 4 * gap, 5 * gap]);
	});

	it('never dispatches more than maxPerWindow in any window', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 5, windowMs: 1000 });
		const granted = acquireAll(limiter, 12);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(granted).toHaveLength(12);
		for (const start of granted) {
			// Both ends included: a turn exactly one window after another shares a span with it.
			const inWindow = granted.filter((at) => at >= start && at <= start + 1000);
			expect(inWindow.length).toBeLessThanOrEqual(5);
		}
		const next = 1000 + M;
		expect(granted.map((at) => at - 1_000_000)).toEqual([
			...Array<number>(5).fill(0),
			...Array<number>(5).fill(next),
			...Array<number>(2).fill(2 * next),
		]);
	});

	it('a full window opens only once its oldest turn is the window PLUS the margin old', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 2, windowMs: 1000 });
		const granted = acquireAll(limiter, 3);
		await vi.advanceTimersByTimeAsync(1000);
		// Exactly one window later the two turns still count: a third would make three inside
		// a span of 1000 ms with both ends included.
		expect(granted).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(M - 1);
		expect(granted).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted.map((at) => at - 1_000_000)).toEqual([0, 0, 1000 + M]);
	});

	it('marginMs is configurable: 0 is the bare arithmetic, a negative or non-finite one is refused', async () => {
		const bare = createRateLimiter({ maxPerWindow: 1, windowMs: 1000, minIntervalMs: 100, marginMs: 0 });
		const granted = acquireAll(bare, 2);
		await vi.advanceTimersByTimeAsync(999);
		expect(granted).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted.map((at) => at - 1_000_000)).toEqual([0, 1000]);

		const wide = createRateLimiter({ minIntervalMs: 100, marginMs: 40 });
		const spaced = acquireAll(wide, 2);
		await vi.advanceTimersByTimeAsync(139);
		expect(spaced).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(spaced).toHaveLength(2);

		expect(() => createRateLimiter({ minIntervalMs: 100, marginMs: -1 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ minIntervalMs: 100, marginMs: Number.NaN })).toThrow(ConfigError);
		expect(() => createRateLimiter({ minIntervalMs: 100, marginMs: Infinity })).toThrow(ConfigError);
	});

	it('a timer that fires early is not believed: the turn waits for the clock', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 1, windowMs: 1000 });
		const arm = globalThis.setTimeout;
		const armed = vi.spyOn(globalThis, 'setTimeout');
		// The first wake-up comes a millisecond before it was asked for.
		armed.mockImplementationOnce((callback: () => void, ms?: number) => arm(callback, (ms ?? 0) - 1));
		const granted = acquireAll(limiter, 2);
		await vi.advanceTimersByTimeAsync(1000 + M - 1);
		expect(granted).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted.map((at) => at - 1_000_000)).toEqual([0, 1000 + M]);
		expect(armed).toHaveBeenCalledTimes(2);
	});

	it('spacing only: one per interval however many callers wait', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 1100 });
		const granted = acquireAll(limiter, 3);
		await vi.advanceTimersByTimeAsync(0);
		expect(granted).toHaveLength(1);
		const gap = 1100 + M;
		await vi.advanceTimersByTimeAsync(gap - 1);
		expect(granted).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(gap);
		expect(granted.map((at) => at - 1_000_000)).toEqual([0, gap, 2 * gap]);

		// The gap is start to start: a caller arriving later waits out only the remainder.
		await vi.advanceTimersByTimeAsync(600);
		const late = acquireAll(limiter, 1);
		await vi.advanceTimersByTimeAsync(gap - 600 - 1);
		expect(late).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(late).toEqual([1_000_000 + 3 * gap]);
	});

	it('the first acquire on an idle limiter resolves without a timer', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 5, minIntervalMs: 250 });
		const result = limiter.acquire();
		expect(vi.getTimerCount()).toBe(0);
		await expect(result).resolves.toBeUndefined();
	});

	it('lower priority number is served first, FIFO within', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 100 });
		const order: string[] = [];
		const queue = (name: string, priority?: number) =>
			void limiter.acquire(priority).then(() => order.push(name));
		queue('first');
		queue('low-1', 1);
		queue('low-2', 1);
		queue('high-1', 0);
		queue('default');
		queue('lower', 2);
		await vi.advanceTimersByTimeAsync(1000);
		expect(order).toEqual(['first', 'high-1', 'default', 'low-1', 'low-2', 'lower']);
	});

	it('pause holds every priority, then dispatch resumes', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 100 });
		limiter.pause(2000);
		// A shorter pause does not cut a longer one short.
		limiter.pause(10);
		const order: string[] = [];
		void limiter.acquire(1).then(() => order.push(`background@${Date.now() - 1_000_000}`));
		void limiter.acquire(0).then(() => order.push(`interactive@${Date.now() - 1_000_000}`));
		await vi.advanceTimersByTimeAsync(1999);
		expect(order).toEqual([]);

		await vi.advanceTimersByTimeAsync(1);
		expect(order).toEqual(['interactive@2000']);
		await vi.advanceTimersByTimeAsync(100 + M);
		expect(order).toEqual(['interactive@2000', `background@${2100 + M}`]);
	});

	it('block rejects new acquires with the given error until the time', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 5 });
		const spent = new RateLimitError('day budget spent', {
			status: 429,
			url: 'https://api.example.org/x',
		});
		limiter.block(1_000_000 + 60_000, spent);
		expect(limiter.blockedUntil()).toBe(1_060_000);
		await expect(limiter.acquire()).rejects.toBe(spent);
		await vi.advanceTimersByTimeAsync(59_999);
		await expect(limiter.acquire(0)).rejects.toBe(spent);
		expect(limiter.blockedUntil()).toBe(1_060_000);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('block rejects waiters already queued', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 1000 });
		const spent = new Error('day budget spent');
		await limiter.acquire();
		const outcomes = [limiter.acquire(), limiter.acquire(1)].map((waiter) =>
			waiter.catch((e: unknown) => e),
		);
		limiter.block(Date.now() + 60_000, spent);
		expect(await Promise.all(outcomes)).toEqual([spent, spent]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('after the block time an acquire resolves; blockedUntil() is 0', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 5 });
		expect(limiter.blockedUntil()).toBe(0);
		limiter.block(Date.now() + 60_000, new Error('spent'));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(limiter.blockedUntil()).toBe(0);
		await expect(limiter.acquire()).resolves.toBeUndefined();

		// A block time that has already passed changes nothing.
		limiter.block(Date.now() - 1, new Error('late'));
		expect(limiter.blockedUntil()).toBe(0);
		await expect(limiter.acquire()).resolves.toBeUndefined();
	});

	it('no timer is pending while the queue is empty', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 2, windowMs: 1000, minIntervalMs: 100 });
		const granted = acquireAll(limiter, 5);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(granted).toHaveLength(5);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a pause with an empty window does not spin', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 5 });
		const setTimer = vi.spyOn(globalThis, 'setTimeout');
		limiter.pause(5000);
		const granted = acquireAll(limiter, 1);
		expect(vi.getTimerCount()).toBe(1);
		expect(setTimer).toHaveBeenCalledTimes(1);
		expect(setTimer.mock.calls[0]?.[1]).toBe(5000);
		await vi.advanceTimersByTimeAsync(5000);
		expect(granted).toEqual([1_005_000]);
		expect(setTimer).toHaveBeenCalledTimes(1);

		// A pause set while a turn is pending re-arms the one timer for the new mark.
		const spaced = createRateLimiter({ minIntervalMs: 100 });
		const turns = acquireAll(spaced, 2);
		spaced.pause(3000);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(3000);
		expect(turns).toEqual([1_005_000, 1_008_000]);
	});

	it('refuses a limiter without a budget, and a count or duration out of range, with ConfigError', () => {
		expect(() => createRateLimiter({})).toThrow(ConfigError);
		expect(() => createRateLimiter({ windowMs: 1000 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ minIntervalMs: 0 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ maxPerWindow: 0 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ maxPerWindow: 2.5 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ maxPerWindow: 5, windowMs: 0 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ minIntervalMs: -1 })).toThrow(ConfigError);
	});

	it('two limiters are independent', async () => {
		const one = createRateLimiter({ minIntervalMs: 1000 });
		const two = createRateLimiter({ minIntervalMs: 1000 });
		one.pause(60_000);
		one.block(Date.now() + 60_000, new Error('spent'));
		const granted = acquireAll(two, 1);
		await vi.advanceTimersByTimeAsync(0);
		expect(granted).toEqual([1_000_000]);
		expect(two.blockedUntil()).toBe(0);
	});

	it('a system clock set back does not stall spacing', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 100 });
		await limiter.acquire();
		vi.setSystemTime(Date.now() - 3_600_000);
		let granted = false;
		void limiter.acquire().then(() => (granted = true));
		await vi.advanceTimersByTimeAsync(99 + M);
		expect(granted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a system clock set back does not stall the window', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 2, windowMs: 1000 });
		await limiter.acquire();
		await limiter.acquire();
		vi.setSystemTime(Date.now() - 3_600_000);
		let granted = false;
		void limiter.acquire().then(() => (granted = true));
		await vi.advanceTimersByTimeAsync(999 + M);
		expect(granted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted).toBe(true);
	});

	it('a system clock set back does not extend a pause or a block', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 10 });
		limiter.pause(1000);
		limiter.block(
			Date.now() + 5000,
			new RateLimitError('quota', { status: 429, url: 'https://x.example' }),
		);
		vi.setSystemTime(Date.now() - 3_600_000);
		await expect(limiter.acquire()).rejects.toBeInstanceOf(RateLimitError);
		// The block reports its end on the clock as it now reads.
		expect(limiter.blockedUntil()).toBe(Date.now() + 5000);
		await vi.advanceTimersByTimeAsync(5000);
		expect(limiter.blockedUntil()).toBe(0);
		await expect(limiter.acquire()).resolves.toBeUndefined();

		limiter.pause(1000);
		vi.setSystemTime(Date.now() - 3_600_000);
		let granted = false;
		void limiter.acquire().then(() => (granted = true));
		await vi.advanceTimersByTimeAsync(999);
		expect(granted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted).toBe(true);
	});

	it('a system clock set forward ends a block: time spent asleep counts', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 10 });
		limiter.block(Date.now() + 3_600_000, new Error('quota'));
		vi.setSystemTime(Date.now() + 3_600_000);
		expect(limiter.blockedUntil()).toBe(0);
		await expect(limiter.acquire()).resolves.toBeUndefined();
	});

	it('without performance.now a clock set back costs at most the wait already asked for', async () => {
		// Put back before the fake timers are uninstalled, which restore the real object.
		vi.stubGlobal('performance', undefined);
		try {
			const limiter = createRateLimiter({ minIntervalMs: 100 });
			await limiter.acquire();
			vi.setSystemTime(Date.now() - 3_600_000);
			let granted = false;
			void limiter.acquire().then(() => (granted = true));
			await vi.advanceTimersByTimeAsync(200);
			expect(granted).toBe(true);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('a later, shorter block does not cut a longer one short', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 10 });
		const day = new Error('day quota');
		const fallback = new Error('fallback');
		limiter.block(Date.now() + 3_600_000, day);
		limiter.block(Date.now() + 60_000, fallback);
		expect(limiter.blockedUntil()).toBe(Date.now() + 3_600_000);
		await expect(limiter.acquire()).rejects.toBe(day);
		// A longer one does replace it, error included.
		limiter.block(Date.now() + 7_200_000, fallback);
		expect(limiter.blockedUntil()).toBe(Date.now() + 7_200_000);
		await expect(limiter.acquire()).rejects.toBe(fallback);
	});

	it('a pause longer than the longest platform timer sleeps on one timer instead of spinning', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 10 });
		const thirtyDays = 30 * 24 * 3_600_000;
		limiter.pause(thirtyDays);
		const armed = vi.spyOn(globalThis, 'setTimeout');
		let granted = false;
		void limiter.acquire().then(() => (granted = true));
		await vi.advanceTimersByTimeAsync(300);
		expect(armed).toHaveBeenCalledTimes(1);
		expect(armed.mock.calls[0]?.[1]).toBe(MAX_TIMER_MS);
		await vi.advanceTimersByTimeAsync(thirtyDays - 301);
		expect(granted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted).toBe(true);
	});
});

describe('rate limiter figures that are no duration', () => {
	it('refuses a windowMs or minIntervalMs that is NaN or infinite', () => {
		for (const options of [
			{ maxPerWindow: 5, windowMs: Number.NaN },
			{ maxPerWindow: 5, windowMs: Number.POSITIVE_INFINITY },
			{ minIntervalMs: Number.NaN },
			{ minIntervalMs: Number.POSITIVE_INFINITY },
			{ minIntervalMs: '100' as never },
		]) {
			expect(() => createRateLimiter(options)).toThrow(ConfigError);
		}
	});

	it('refuses null instead of taking the default, which stands for a value left out only', () => {
		for (const field of ['windowMs', 'minIntervalMs', 'marginMs']) {
			expect(() => createRateLimiter({ maxPerWindow: 5, [field]: null })).toThrow(ConfigError);
			expect(() => createRateLimiter({ maxPerWindow: 5, [field]: undefined })).not.toThrow();
		}
	});
});
