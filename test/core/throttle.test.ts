import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	DEFAULT_THROTTLE_BASE_DELAY_MS,
	DEFAULT_THROTTLE_MAX_DELAY_MS,
	DEFAULT_THROTTLE_MAX_PAUSE_MS,
	DEFAULT_THROTTLE_MAX_WAIT_MS,
	RateLimitError,
	createQueueDeadline,
	createRateLimiter,
	createThrottle,
} from '../../src/core/index';
import { tick } from './helpers';

function refuse(remainingMs: number): RateLimitError {
	return new RateLimitError('paused', {
		status: 429,
		url: 'https://example.org/x',
		retryAfterMs: remainingMs,
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('the shared pause', () => {
	it('honours Retry-After, bounded by maxPauseMs, and reports the pause it started', () => {
		const throttle = createThrottle({ maxPauseMs: 60_000 });
		expect(throttle.throttled(3_000)).toBe(3_000);
		expect(throttle.remainingMs()).toBe(3_000);
		const other = createThrottle({ maxPauseMs: 60_000 });
		expect(other.throttled(Number.MAX_SAFE_INTEGER)).toBe(60_000);
	});

	it('without Retry-After pauses baseDelayMs, doubling per consecutive throttle up to maxDelayMs, and starts over after an answer', async () => {
		const throttle = createThrottle({ baseDelayMs: 1_000, maxDelayMs: 3_000 });
		expect(throttle.throttled()).toBe(1_000);
		await tick(1_000);
		expect(throttle.throttled()).toBe(2_000);
		await tick(2_000);
		expect(throttle.throttled()).toBe(3_000);
		await tick(3_000);
		throttle.answered();
		expect(throttle.throttled()).toBe(1_000);
	});

	it('answers of one burst do not double the pause again', () => {
		const throttle = createThrottle({ baseDelayMs: 1_000 });
		expect(throttle.throttled()).toBe(1_000);
		// Answers to requests already on the wire when the pause began.
		expect(throttle.throttled()).toBe(1_000);
		expect(throttle.throttled()).toBe(1_000);
		expect(throttle.remainingMs()).toBe(1_000);
	});

	it('a later, shorter Retry-After never shortens a pause in force', async () => {
		const throttle = createThrottle();
		throttle.throttled(9_000);
		await tick(1_000);
		throttle.throttled(1_000);
		expect(throttle.remainingMs()).toBe(8_000);
	});

	it('a baseDelayMs of 0 starts no pause without a Retry-After', () => {
		const throttle = createThrottle({ baseDelayMs: 0 });
		expect(throttle.throttled()).toBe(0);
		expect(throttle.remainingMs()).toBe(0);
		// Nonsense figures are no figure.
		expect(throttle.throttled(Number.NaN)).toBe(0);
		expect(throttle.throttled(-5)).toBe(0);
	});

	it('is measured on the monotonic clock: a system clock set back does not lengthen it', async () => {
		const throttle = createThrottle();
		throttle.throttled(3_000);
		await tick(1_000);
		vi.setSystemTime(Date.now() - 3_600_000);
		expect(throttle.remainingMs()).toBe(2_000);
	});
});

describe('the defaults', () => {
	it('pauses 5 s, doubling up to 60 s, honours a Retry-After up to 300 s and lets a caller wait 10 s', async () => {
		expect([
			DEFAULT_THROTTLE_BASE_DELAY_MS,
			DEFAULT_THROTTLE_MAX_DELAY_MS,
			DEFAULT_THROTTLE_MAX_PAUSE_MS,
			DEFAULT_THROTTLE_MAX_WAIT_MS,
		]).toEqual([5_000, 60_000, 300_000, 10_000]);
		const throttle = createThrottle();
		const pauses: number[] = [];
		for (let step = 0; step < 6; step++) {
			const pause = throttle.throttled();
			pauses.push(pause);
			await tick(pause);
		}
		expect(pauses).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
		expect(createThrottle().throttled(Number.MAX_SAFE_INTEGER)).toBe(300_000);

		const waiting = createThrottle();
		waiting.throttled(10_000);
		expect(() => waiting.admit(refuse)).not.toThrow();
		waiting.throttled(10_001);
		expect(() => waiting.admit(refuse)).toThrow(RateLimitError);
	});
});

describe('waiting and refusing', () => {
	it('admit refuses at once when the pause left exceeds maxWaitMs', () => {
		const throttle = createThrottle({ maxWaitMs: 5_000 });
		throttle.admit(refuse);
		throttle.throttled(6_000);
		expect(() => throttle.admit(refuse)).toThrow(RateLimitError);
		const error = (() => {
			try {
				throttle.admit(refuse);
			} catch (caught) {
				return caught as RateLimitError;
			}
			return undefined;
		})();
		expect(error?.retryAfterMs).toBe(6_000);
	});

	it('wait sits out a short pause, and a pause extended during the wait as well', async () => {
		const throttle = createThrottle({ maxWaitMs: 10_000 });
		throttle.throttled(1_000);
		let done = false;
		const waiting = throttle.wait(refuse).then(() => {
			done = true;
		});
		await tick(500);
		// Extended while the caller sleeps: the caller must not go out at the old end.
		throttle.throttled(2_000);
		await tick(600);
		expect(done).toBe(false);
		await tick(1_400);
		await waiting;
		expect(done).toBe(true);
		expect(Date.now()).toBe(1_002_500);
	});

	it('wait refuses when the pause is extended beyond maxWaitMs during the wait', async () => {
		const throttle = createThrottle({ maxWaitMs: 3_000 });
		throttle.throttled(1_000);
		const waiting = throttle.wait(refuse).catch((error: unknown) => error);
		await tick(500);
		throttle.throttled(30_000);
		await tick(600);
		expect(await waiting).toBeInstanceOf(RateLimitError);
	});

	it('wait gives up with the deadline error when the pause would outlast it', async () => {
		const throttle = createThrottle();
		throttle.throttled(5_000);
		const deadline = createQueueDeadline(2_000);
		await expect(throttle.wait(refuse, { deadline })).rejects.toMatchObject({
			name: 'TimeoutError',
			queued: true,
		});
	});

	it('a governed limiter holds its waiters through a short pause and rejects them through `turn` for a long one', async () => {
		const throttle = createThrottle({ maxWaitMs: 5_000 });
		const limiter = createRateLimiter({ minIntervalMs: 100, marginMs: 0 });
		throttle.govern(limiter);
		await limiter.acquire();
		let firstAt = -1;
		const first = throttle.turn(limiter, refuse).then(() => {
			firstAt = Date.now();
		});
		throttle.throttled(2_000);
		await tick(2_000);
		await first;
		expect(firstAt).toBe(1_002_000);

		const second = throttle.turn(limiter, refuse).catch((error: unknown) => error);
		throttle.throttled(60_000);
		await tick(0);
		const refused = await second;
		expect(refused).toBeInstanceOf(RateLimitError);
		expect((refused as RateLimitError).retryAfterMs).toBe(60_000);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('`turn` passes other rejections of the limiter through', async () => {
		const throttle = createThrottle();
		const limiter = createRateLimiter({ minIntervalMs: 100 });
		const own = new Error('blocked for another reason');
		limiter.block(Date.now() + 10_000, own);
		await expect(throttle.turn(limiter, refuse)).rejects.toBe(own);
	});

	it('leaves no timer behind once nothing waits', async () => {
		const throttle = createThrottle();
		throttle.throttled(1_000);
		const waiting = throttle.wait(refuse);
		await tick(1_000);
		await waiting;
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('configuration', () => {
	it('refuses unknown options and figures that are not durations, naming the provider', () => {
		expect(() => createThrottle({ base: 1 } as never, { provider: 'x' })).toThrow(
			'x: unknown throttle option `base`',
		);
		for (const options of [
			{ baseDelayMs: -1 },
			{ maxDelayMs: Number.NaN },
			{ maxPauseMs: 0 },
			{ maxPauseMs: Number.POSITIVE_INFINITY },
			{ maxWaitMs: '5' },
		]) {
			expect(() => createThrottle(options as never)).toThrow(ConfigError);
		}
		expect(() => createThrottle(null as never)).toThrow(ConfigError);
	});
});
