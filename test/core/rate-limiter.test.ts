import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	MAX_TIMER_MS,
	RateLimitError,
	createRateLimiter,
	type RateLimiter,
} from '../../src/core/index';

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
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('keeps the minimum gap between dispatches', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 5, windowMs: 1000, minSpacingMs: 250 });
		const granted = acquireAll(limiter, 6);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(granted).toHaveLength(6);
		for (let index = 1; index < granted.length; index++) {
			expect((granted[index] as number) - (granted[index - 1] as number)).toBeGreaterThanOrEqual(250);
		}
		// Four gaps of 250 ms fill the window exactly; the sixth turn opens with the window.
		expect(granted.map((at) => at - 1_000_000)).toEqual([0, 250, 500, 750, 1000, 1250]);
	});

	it('never dispatches more than maxPerWindow in any window', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 5, windowMs: 1000 });
		const granted = acquireAll(limiter, 12);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(granted).toHaveLength(12);
		for (const start of granted) {
			const inWindow = granted.filter((at) => at >= start && at < start + 1000);
			expect(inWindow.length).toBeLessThanOrEqual(5);
		}
		expect(granted.map((at) => at - 1_000_000)).toEqual([
			0, 0, 0, 0, 0, 1000, 1000, 1000, 1000, 1000, 2000, 2000,
		]);
	});

	it('spacing only: one per interval however many callers wait', async () => {
		const limiter = createRateLimiter({ minSpacingMs: 1100 });
		const granted = acquireAll(limiter, 3);
		await vi.advanceTimersByTimeAsync(0);
		expect(granted).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1099);
		expect(granted).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1100);
		expect(granted.map((at) => at - 1_000_000)).toEqual([0, 1100, 2200]);

		// The gap is start to start: a caller arriving later waits out only the remainder.
		await vi.advanceTimersByTimeAsync(600);
		const late = acquireAll(limiter, 1);
		await vi.advanceTimersByTimeAsync(499);
		expect(late).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(late).toEqual([1_003_300]);
	});

	it('the first acquire on an idle limiter resolves without a timer', async () => {
		const limiter = createRateLimiter({ maxPerWindow: 5, minSpacingMs: 250 });
		const result = limiter.acquire();
		expect(vi.getTimerCount()).toBe(0);
		await expect(result).resolves.toBeUndefined();
	});

	it('lower priority number is served first, FIFO within', async () => {
		const limiter = createRateLimiter({ minSpacingMs: 100 });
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
		const limiter = createRateLimiter({ minSpacingMs: 100 });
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
		await vi.advanceTimersByTimeAsync(100);
		expect(order).toEqual(['interactive@2000', 'background@2100']);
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
		const limiter = createRateLimiter({ minSpacingMs: 1000 });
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
		const limiter = createRateLimiter({ maxPerWindow: 2, windowMs: 1000, minSpacingMs: 100 });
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
		const spaced = createRateLimiter({ minSpacingMs: 100 });
		const turns = acquireAll(spaced, 2);
		spaced.pause(3000);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(3000);
		expect(turns).toEqual([1_005_000, 1_008_000]);
	});

	it('neither maxPerWindow nor minSpacingMs throws ConfigError', () => {
		expect(() => createRateLimiter({})).toThrow(ConfigError);
		expect(() => createRateLimiter({ windowMs: 1000 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ minSpacingMs: 0 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ maxPerWindow: 0 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ maxPerWindow: 2.5 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ maxPerWindow: 5, windowMs: 0 })).toThrow(ConfigError);
		expect(() => createRateLimiter({ minSpacingMs: -1 })).toThrow(ConfigError);
	});

	it('two limiters are independent', async () => {
		const one = createRateLimiter({ minSpacingMs: 1000 });
		const two = createRateLimiter({ minSpacingMs: 1000 });
		one.pause(60_000);
		one.block(Date.now() + 60_000, new Error('spent'));
		const granted = acquireAll(two, 1);
		await vi.advanceTimersByTimeAsync(0);
		expect(granted).toEqual([1_000_000]);
		expect(two.blockedUntil()).toBe(0);
	});
	it('a system clock set back does not stall spacing', async () => {
		const limiter = createRateLimiter({ minSpacingMs: 100 });
		await limiter.acquire();
		vi.setSystemTime(Date.now() - 3_600_000);
		let granted = false;
		void limiter.acquire().then(() => (granted = true));
		await vi.advanceTimersByTimeAsync(99);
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
		await vi.advanceTimersByTimeAsync(999);
		expect(granted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(granted).toBe(true);
	});

	it('a system clock set back does not extend a pause or a block', async () => {
		const limiter = createRateLimiter({ minSpacingMs: 10 });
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
		const limiter = createRateLimiter({ minSpacingMs: 10 });
		limiter.block(Date.now() + 3_600_000, new Error('quota'));
		vi.setSystemTime(Date.now() + 3_600_000);
		expect(limiter.blockedUntil()).toBe(0);
		await expect(limiter.acquire()).resolves.toBeUndefined();
	});

	it('without performance.now a clock set back costs at most the wait already asked for', async () => {
		// Put back before the fake timers are uninstalled, which restore the real object.
		vi.stubGlobal('performance', undefined);
		try {
			const limiter = createRateLimiter({ minSpacingMs: 100 });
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
		const limiter = createRateLimiter({ minSpacingMs: 10 });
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
		const limiter = createRateLimiter({ minSpacingMs: 10 });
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
