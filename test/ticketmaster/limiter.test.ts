import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RATE_MARGIN_MS } from '../../src/core/index';
import { TicketmasterQuotaError } from '../../src/ticketmaster/index';
import { createTicketmasterLimiter } from '../../src/ticketmaster/limiter';
import type { TicketmasterLimiterOptions } from '../../src/ticketmaster/limiter';
import { BASE_URL, NOW } from './fixtures';

const URL_OF_REQUEST = `${BASE_URL}/events.json?apikey=secret`;
const HOUR = 60 * 60 * 1000;

function limiterWith(overrides: Partial<TicketmasterLimiterOptions> = {}) {
	return createTicketmasterLimiter({
		requestsPerSecond: 2,
		minIntervalMs: 500,
		spikeCooldownMs: 1000,
		unknownCooldownMs: 1500,
		quotaBlockFallbackMs: 30 * 60 * 1000,
		// The kind's cool-down alone: the throttle's own growing delay is tested in transport.
		throttle: { baseDelayMs: 0, maxDelayMs: 0 },
		...overrides,
	});
}

/** Dispatch times (ms since the test start) of `count` acquires issued at once. */
function dispatchTimes(limiter: ReturnType<typeof limiterWith>, count: number): number[] {
	const times: number[] = [];
	for (let index = 0; index < count; index++) {
		void limiter.acquire().then(() => times.push(Date.now() - NOW));
	}
	return times;
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('the Ticketmaster limiter', () => {
	it('keeps the minimum gap between two dispatches', async () => {
		const times = dispatchTimes(limiterWith({ requestsPerSecond: 5, minIntervalMs: 200 }), 3);
		await vi.advanceTimersByTimeAsync(2000);
		// The core limiter adds its safety margin to the configured gap.
		const gap = 200 + DEFAULT_RATE_MARGIN_MS;
		expect(times).toEqual([0, gap, 2 * gap]);
	});

	it('never dispatches more than the budget inside one sliding second', async () => {
		const times = dispatchTimes(limiterWith({ requestsPerSecond: 2, minIntervalMs: 100 }), 7);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(times).toHaveLength(7);
		for (const start of times) {
			expect(times.filter((time) => time >= start && time < start + 1000).length).toBeLessThanOrEqual(
				2,
			);
		}
	});

	it('serves waiters by lane (high, normal, low), in arrival order within a lane', async () => {
		const limiter = limiterWith();
		const order: string[] = [];
		void limiter.acquire().then(() => order.push('first'));
		void limiter.acquire('low').then(() => order.push('low-1'));
		void limiter.acquire('low').then(() => order.push('low-2'));
		void limiter.acquire('normal').then(() => order.push('normal-1'));
		void limiter.acquire('high').then(() => order.push('high-1'));
		void limiter.acquire().then(() => order.push('normal-2'));
		void limiter.acquire('high').then(() => order.push('high-2'));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(order).toEqual(['first', 'high-1', 'high-2', 'normal-1', 'normal-2', 'low-1', 'low-2']);
	});

	it('tells a plausible day-counter reset from one that is not', () => {
		const limiter = limiterWith();
		expect(limiter.isPlausibleReset(NOW + HOUR)).toBe(true);
		expect(limiter.isPlausibleReset(NOW + 25 * HOUR)).toBe(true);
		expect(limiter.isPlausibleReset(NOW + 25 * HOUR + 1)).toBe(false);
		expect(limiter.isPlausibleReset(NOW)).toBe(false);
		expect(limiter.isPlausibleReset(0)).toBe(false);
		expect(limiter.isPlausibleReset(Number.NaN)).toBe(false);
		expect(limiter.isPlausibleReset(undefined)).toBe(false);
	});

	it('refuses every call after a quota notice until the reset, and allows them after it', async () => {
		const limiter = limiterWith();
		const error = limiter.blockForQuota(NOW + 2 * HOUR, URL_OF_REQUEST);
		expect(error).toBeInstanceOf(TicketmasterQuotaError);
		expect(error.resetAtMs).toBe(NOW + 2 * HOUR);
		expect(limiter.quotaBlockedUntil()).toBe(NOW + 2 * HOUR);
		await expect(limiter.acquire()).rejects.toBe(error);
		await expect(limiter.acquire('low')).rejects.toBe(error);

		await vi.advanceTimersByTimeAsync(2 * HOUR + 1);
		expect(limiter.quotaBlockedUntil()).toBe(0);
		await expect(limiter.acquire()).resolves.toBeUndefined();
	});

	it('rejects the calls already queued when the quota runs out', async () => {
		const limiter = limiterWith();
		await limiter.acquire();
		const queued = [limiter.acquire(), limiter.acquire('low')];
		const outcomes = Promise.allSettled(queued);
		const error = limiter.blockForQuota(NOW + HOUR, URL_OF_REQUEST);
		for (const outcome of await outcomes) {
			expect(outcome).toEqual({ status: 'rejected', reason: error });
		}
	});

	it('pauses briefly after a spike and then continues', async () => {
		const limiter = limiterWith();
		await limiter.acquire();
		limiter.throttled('spike');
		let dispatched = false;
		void limiter.acquire().then(() => {
			dispatched = true;
		});
		await vi.advanceTimersByTimeAsync(999);
		expect(dispatched).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(dispatched).toBe(true);
	});

	it('pauses longer after an unclassified 429', async () => {
		const limiter = limiterWith();
		limiter.throttled('unknown');
		let dispatched = false;
		void limiter.acquire().then(() => {
			dispatched = true;
		});
		await vi.advanceTimersByTimeAsync(1499);
		expect(dispatched).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(dispatched).toBe(true);
	});

	it('ignores a reset that is not a day counter and blocks for the fallback instead', () => {
		const fallback = 30 * 60 * 1000;
		expect(limiterWith().blockForQuota(NOW + 26 * HOUR, URL_OF_REQUEST).resetAtMs).toBe(NOW + fallback);
		expect(limiterWith().blockForQuota(NOW - 1000, URL_OF_REQUEST).resetAtMs).toBe(NOW + fallback);
		expect(limiterWith().blockForQuota(Number.NaN, URL_OF_REQUEST).resetAtMs).toBe(NOW + fallback);
		expect(limiterWith().blockForQuota(undefined, URL_OF_REQUEST).resetAtMs).toBe(NOW + fallback);
		expect(limiterWith().blockForQuota(NOW + 25 * HOUR, URL_OF_REQUEST).resetAtMs).toBe(NOW + 25 * HOUR);
	});

	it('schedules ONE finite wait for a cooldown with an empty window (no busy loop)', async () => {
		const limiter = limiterWith();
		limiter.throttled('spike');
		let dispatched = false;
		void limiter.acquire().then(() => {
			dispatched = true;
		});
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(1000);
		expect(dispatched).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('keeps the key out of the quota error', () => {
		const error = limiterWith().blockForQuota(NOW + HOUR, URL_OF_REQUEST);
		expect(error.url).toBe(`${BASE_URL}/events.json`);
		expect(error.message).not.toContain('secret');
		expect(error.status).toBe(429);
	});

	it('rejects an unknown priority with TypeError instead of serving it as normal', async () => {
		const limiter = limiterWith();
		for (const priority of ['urgent', 'HIGH', 'toString', '']) {
			await expect(limiter.acquire(priority as never)).rejects.toBeInstanceOf(TypeError);
		}
		await expect(limiter.acquire('low')).resolves.toBeUndefined();
	});
});
