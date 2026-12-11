import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	HttpError,
	NetworkError,
	StalledError,
	TimeoutError,
	createStallBreaker,
	isStallError,
} from '../../src/core/internal';

const stall = (): Promise<never> => Promise.reject(new TimeoutError('slow', { timeoutMs: 5 }));
const lost = (): Promise<never> => Promise.reject(new NetworkError('reset'));
const ok = (): Promise<string> => Promise.resolve('ok');

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(0);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('stall breaker', () => {
	it('opens after two stalls in a row and refuses for ten seconds without sending', async () => {
		const breaker = createStallBreaker(undefined, { provider: 'test', subject: 'example.org' });
		await expect(breaker.observe(stall)).rejects.toBeInstanceOf(TimeoutError);
		breaker.check();
		await expect(breaker.observe(lost)).rejects.toBeInstanceOf(NetworkError);
		let error: unknown;
		try {
			breaker.check();
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(StalledError);
		expect(error).toMatchObject({ provider: 'test', retryAfterMs: 10_000 });
		expect((error as StalledError).cause).toBeInstanceOf(NetworkError);
		expect((error as Error).message).toBe(
			'test: request not sent: example.org stalled (2 requests in a row timed out or lost their connection); sent again in 10000 ms',
		);
		await vi.advanceTimersByTimeAsync(9_999);
		expect(() => breaker.check()).toThrow(StalledError);
		await vi.advanceTimersByTimeAsync(1);
		breaker.check();
	});

	it('rounds the cool-down left up to a whole millisecond, so a retry after it is never early', async () => {
		const breaker = createStallBreaker({ failures: 1, cooldownMs: 1_000 });
		await breaker.observe(stall).catch(() => undefined);
		vi.advanceTimersByTime(2.5);
		let error: unknown;
		try {
			breaker.check();
		} catch (caught) {
			error = caught;
		}
		expect((error as StalledError).retryAfterMs).toBe(998);
		expect((error as Error).message).toMatch(/sent again in 998 ms$/);
	});

	it('an answer in between resets the count; so does any other failure', async () => {
		const breaker = createStallBreaker({ failures: 2, cooldownMs: 1_000 });
		await breaker.observe(stall).catch(() => undefined);
		await breaker.observe(ok);
		await breaker.observe(stall).catch(() => undefined);
		breaker.check();
		await breaker
			.observe(() => Promise.reject(new HttpError('HTTP 500', { status: 500, url: 'u' })))
			.catch(() => undefined);
		await breaker.observe(stall).catch(() => undefined);
		breaker.check();
	});

	it('half open after the cool-down: one more stall opens it again, an answer closes it', async () => {
		const breaker = createStallBreaker({ failures: 3, cooldownMs: 1_000 });
		for (let index = 0; index < 3; index++) await breaker.observe(stall).catch(() => undefined);
		expect(() => breaker.check()).toThrow(StalledError);
		await vi.advanceTimersByTimeAsync(1_000);
		breaker.check();
		await breaker.observe(stall).catch(() => undefined);
		expect(() => breaker.check()).toThrow(StalledError);
		await vi.advanceTimersByTimeAsync(1_000);
		breaker.check();
		expect(await breaker.observe(ok)).toBe('ok');
		await breaker.observe(stall).catch(() => undefined);
		breaker.check();
	});

	it('false switches it off', async () => {
		const breaker = createStallBreaker(false);
		for (let index = 0; index < 10; index++) await breaker.observe(stall).catch(() => undefined);
		breaker.check();
	});

	it('a timeout spent waiting for a turn is no stall: nothing was sent', () => {
		expect(isStallError(new TimeoutError('slow', { timeoutMs: 5 }))).toBe(true);
		expect(isStallError(new NetworkError('reset'))).toBe(true);
		expect(isStallError(new TimeoutError('queued', { timeoutMs: 5, queued: true }))).toBe(false);
		expect(isStallError(new Error('x'))).toBe(false);
	});

	it('refuses options that are not a count and a duration, naming the option', () => {
		expect(() => createStallBreaker({ failures: 0 }, { provider: 'p' })).toThrow(
			'p: `stallBreaker.failures` must be a positive integer, got 0.',
		);
		for (const options of [
			{ failures: 1.5 },
			{ cooldownMs: 0 },
			{ cooldownMs: Number.NaN },
			{ cooldownMs: Number.POSITIVE_INFINITY },
			{ cooldown: 5 },
			null,
			true,
			[],
		]) {
			expect(() => createStallBreaker(options as never)).toThrow(ConfigError);
		}
	});

	it('sets no timer of its own', async () => {
		const breaker = createStallBreaker();
		await breaker.observe(stall).catch(() => undefined);
		await breaker.observe(stall).catch(() => undefined);
		expect(vi.getTimerCount()).toBe(0);
	});
});
