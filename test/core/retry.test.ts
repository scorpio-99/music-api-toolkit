import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	HttpError,
	DEFAULT_BACKOFF_MAX_MS,
	NetworkError,
	RateLimitError,
	TimeoutError,
	backoffDelay,
	createSemaphore,
	httpRetryDelay,
	parseRetryAfter,
	retry,
	retryAfterExceeds,
} from '../../src/core/index';

function httpError(status: number, retryAfterMs?: number): HttpError {
	return new HttpError(`HTTP ${status}`, { status, url: 'https://api.example.org/x', retryAfterMs });
}

describe('retry', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('parseRetryAfter reads seconds', () => {
		expect(parseRetryAfter('2')).toBe(2000);
		expect(parseRetryAfter('0.3')).toBe(300);
		expect(parseRetryAfter(' 120 ')).toBe(120_000);
	});

	it('parseRetryAfter reads an HTTP-date relative to now', () => {
		const now = Date.parse('2030-01-01T00:00:00Z');
		expect(parseRetryAfter('Tue, 01 Jan 2030 00:00:30 GMT', now)).toBe(30_000);
		// Without an explicit `now` the clock is read.
		expect(parseRetryAfter('Tue, 01 Jan 2030 00:01:00 GMT')).toBe(60_000);
	});

	it('parseRetryAfter rejects junk', () => {
		const now = Date.parse('2030-01-01T00:00:00Z');
		for (const value of [null, undefined, '', '   ', 'abc', '0', '0.0', '-1', '+5', '1.2.3']) {
			expect(parseRetryAfter(value, now)).toBeUndefined();
		}
		expect(parseRetryAfter('Mon, 31 Dec 2029 23:59:59 GMT', now)).toBeUndefined();
	});

	it('parseRetryAfter keeps a figure too large for a number finite', () => {
		const ms = parseRetryAfter('9'.repeat(400));
		expect(ms).toBe(Number.MAX_SAFE_INTEGER);
		expect(JSON.parse(JSON.stringify({ ms }))).toEqual({ ms: Number.MAX_SAFE_INTEGER });
	});

	it('backoffDelay doubles from the base', () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		expect(backoffDelay(0)).toBe(500);
		expect(backoffDelay(1)).toBe(1000);
		expect(backoffDelay(2)).toBe(2000);
		expect(backoffDelay(1, { baseMs: 100 })).toBe(200);
	});

	it('backoffDelay caps base and Retry-After', () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		expect(backoffDelay(10)).toBe(10_000);
		expect(backoffDelay(0, { retryAfterMs: 60_000 })).toBe(10_000);
		expect(backoffDelay(0, { retryAfterMs: 60_000, maxMs: 30_000 })).toBe(30_000);
	});

	it('backoffDelay prefers Retry-After over the exponent', () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		expect(backoffDelay(3, { retryAfterMs: 1200 })).toBe(1200);
	});

	it('backoffDelay adds jitter below jitterMs', () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.999);
		const delay = backoffDelay(0);
		expect(delay).toBeGreaterThan(500);
		expect(delay).toBeLessThan(1000);
		expect(backoffDelay(0, { jitterMs: 0 })).toBe(500);
	});

	it('retry returns the first success without waiting', async () => {
		const run = vi.fn(async () => 'ok');
		const delay = vi.fn(() => 1000);
		await expect(retry(run, { attempts: 3, delay })).resolves.toBe('ok');
		expect(run).toHaveBeenCalledTimes(1);
		expect(delay).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('retry waits the given delay between attempts', async () => {
		const run = vi.fn<(attempt: number) => Promise<string>>();
		run.mockRejectedValueOnce(new Error('first')).mockResolvedValueOnce('second');
		const result = retry(run, { attempts: 2, delay: () => 750 });

		await vi.advanceTimersByTimeAsync(749);
		expect(run).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(run).toHaveBeenCalledTimes(2);
		await expect(result).resolves.toBe('second');
	});

	it('retry stops when delay returns null and rethrows the same error object', async () => {
		const failure = new Error('definitive');
		const run = vi.fn(async () => Promise.reject(failure));
		await expect(retry(run, { attempts: 5, delay: () => null })).rejects.toBe(failure);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it('retry rethrows the last error after the attempts are used up', async () => {
		const errors = [new Error('one'), new Error('two'), new Error('three')] as const;
		const run = vi.fn(async (attempt: number) =>
			Promise.reject(errors[attempt] ?? new Error('unexpected attempt')),
		);
		const result = retry(run, { attempts: 3, delay: () => 10 });
		const outcome = expect(result).rejects.toBe(errors[2]);
		await vi.advanceTimersByTimeAsync(20);
		await outcome;
		expect(run).toHaveBeenCalledTimes(3);

		const once = vi.fn(async () => Promise.reject(errors[0]));
		await expect(retry(once, { attempts: 1, delay: () => 10 })).rejects.toBe(errors[0]);
		expect(once).toHaveBeenCalledTimes(1);

		for (const attempts of [0, -1, 1.5, Number.NaN]) {
			await expect(retry(once, { attempts, delay: () => 10 })).rejects.toBeInstanceOf(ConfigError);
		}
		expect(once).toHaveBeenCalledTimes(1);
	});

	it('retry passes the failed attempt index to delay and to run', async () => {
		const failure = new Error('again');
		const run = vi.fn(async (attempt: number) => (attempt < 2 ? Promise.reject(failure) : 'ok'));
		const delay = vi.fn((_error: unknown, _attempt: number) => 5);
		const result = retry(run, { attempts: 4, delay });
		await vi.advanceTimersByTimeAsync(10);
		await expect(result).resolves.toBe('ok');
		expect(run.mock.calls.map(([attempt]) => attempt)).toEqual([0, 1, 2]);
		expect(delay.mock.calls).toEqual([
			[failure, 0],
			[failure, 1],
		]);
	});

	it('httpRetryDelay retries 429/500/502/503/504 only', () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const delay = httpRetryDelay();
		for (const status of [429, 500, 502, 503, 504]) expect(delay(httpError(status), 0)).toBe(500);
		expect(delay(httpError(503), 2)).toBe(2000);
		for (const status of [400, 401, 403, 404, 408, 501]) expect(delay(httpError(status), 0)).toBeNull();
		expect(delay(new Error('other'), 0)).toBeNull();
		expect(delay('text', 0)).toBeNull();
	});

	it('httpRetryDelay never retries TimeoutError or NetworkError', () => {
		const delay = httpRetryDelay();
		expect(delay(new TimeoutError('slow', { timeoutMs: 15_000 }), 0)).toBeNull();
		expect(delay(new NetworkError('offline'), 0)).toBeNull();
	});

	it("httpRetryDelay honours the error's retryAfterMs", () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		expect(httpRetryDelay()(httpError(429, 3000), 0)).toBe(3000);
		expect(httpRetryDelay()(httpError(429, 10_000), 0)).toBe(10_000);
		expect(httpRetryDelay({ maxMs: 2000, jitterMs: 0 })(httpError(503, 2000), 0)).toBe(2000);
	});

	it('httpRetryDelay gives up when the server asked for longer than the cap', () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		expect(httpRetryDelay()(httpError(429, 10_001), 0)).toBeNull();
		expect(httpRetryDelay()(httpError(429, 3_600_000), 0)).toBeNull();
		expect(httpRetryDelay({ maxMs: 2000, jitterMs: 0 })(httpError(503, 3000), 0)).toBeNull();
		expect(httpRetryDelay({ maxMs: 3_600_000 })(httpError(429, 3_600_000), 0)).toBe(3_600_000);
		// Without a figure from the server the capped back-off still applies.
		expect(httpRetryDelay()(httpError(503), 20)).toBe(10_000);
	});

	it('a Retry-After beyond the cap is not followed by an early request: the error surfaces', async () => {
		const refused = new RateLimitError('HTTP 429', {
			status: 429,
			url: 'https://api.example.org/x',
			retryAfterMs: 3_600_000,
		});
		const run = vi.fn(async (): Promise<string> => Promise.reject(refused));
		const outcome = retry(run, { attempts: 3, delay: httpRetryDelay() }).catch((e: unknown) => e);
		await vi.advanceTimersByTimeAsync(60_000);
		const error = await outcome;
		expect(error).toBe(refused);
		expect(error).toBeInstanceOf(RateLimitError);
		expect((error as RateLimitError).retryAfterMs).toBe(3_600_000);
		expect(run).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('retryAfterExceeds compares with the cap, the default one included', () => {
		expect(retryAfterExceeds(undefined)).toBe(false);
		expect(retryAfterExceeds(DEFAULT_BACKOFF_MAX_MS)).toBe(false);
		expect(retryAfterExceeds(DEFAULT_BACKOFF_MAX_MS + 1)).toBe(true);
		expect(retryAfterExceeds(5000, 4999)).toBe(true);
		expect(retryAfterExceeds(1e23, 3_600_000)).toBe(true);
	});

	it('backoffDelay takes its jitter from the injected random', () => {
		const spy = vi.spyOn(Math, 'random');
		expect(backoffDelay(0, { random: () => 0.5 })).toBe(750);
		expect(backoffDelay(1, { random: () => 0, jitterMs: 100 })).toBe(1000);
		expect(backoffDelay(0, { retryAfterMs: 1200, random: () => 0.25, jitterMs: 400 })).toBe(1300);
		expect(httpRetryDelay({ random: () => 0.5 })(httpError(500), 0)).toBe(750);
		expect(spy).not.toHaveBeenCalled();
	});

	it('parseRetryAfter reads the first value of a header sent twice', () => {
		expect(parseRetryAfter('120, 120')).toBe(120_000);
		expect(parseRetryAfter('3,60')).toBe(3000);
		expect(parseRetryAfter('-1, 60')).toBeUndefined();
		const now = Date.parse('2030-01-01T00:00:00Z');
		const date = 'Tue, 01 Jan 2030 00:00:30 GMT';
		expect(parseRetryAfter(`${date}, ${date}`, now)).toBe(30_000);
	});

	it('a semaphore slot is free during the pause', async () => {
		const semaphore = createSemaphore(1);
		const order: string[] = [];
		const failing = vi.fn(async (attempt: number) => {
			order.push(`first:${attempt}`);
			if (attempt === 0) throw httpError(503);
			return 'first';
		});
		const first = retry((attempt) => semaphore.run(() => failing(attempt)), {
			attempts: 2,
			delay: () => 1000,
		});
		await vi.advanceTimersByTimeAsync(0);

		// The first call is backing off; the only slot must be free for someone else.
		const second = semaphore.run(async () => {
			order.push('second');
			return 'second';
		});
		await vi.advanceTimersByTimeAsync(0);
		await expect(second).resolves.toBe('second');
		expect(order).toEqual(['first:0', 'second']);

		await vi.advanceTimersByTimeAsync(1000);
		await expect(first).resolves.toBe('first');
		expect(order).toEqual(['first:0', 'second', 'first:1']);
	});
});

describe('retry figures that are no duration', () => {
	it('backoffDelay refuses an attempt that is not a count and figures that are not durations', () => {
		for (const attempt of [-1, 1.5, Number.NaN]) expect(() => backoffDelay(attempt)).toThrow(RangeError);
		for (const options of [
			{ baseMs: Number.NaN },
			{ baseMs: -1 },
			{ maxMs: Number.POSITIVE_INFINITY },
			{ jitterMs: Number.NaN },
			{ retryAfterMs: Number.NaN },
			{ retryAfterMs: '5' as never },
		]) {
			expect(() => backoffDelay(0, options)).toThrow(RangeError);
		}
	});

	it('backoffDelay never answers NaN or a negative delay', () => {
		expect(backoffDelay(0, { retryAfterMs: -5_000, jitterMs: 0 })).toBe(0);
		expect(backoffDelay(3, { jitterMs: 100, random: () => Number.NaN })).toBe(4_000);
		expect(backoffDelay(3, { jitterMs: 100, random: () => 7 })).toBe(4_000);
		expect(backoffDelay(0, { retryAfterMs: Number.POSITIVE_INFINITY, maxMs: 9_000, jitterMs: 0 })).toBe(
			9_000,
		);
	});

	it('retry rejects with RangeError, carrying the failure, when delay answers no duration', async () => {
		const failure = new Error('first');
		for (const answer of [Number.NaN, -1, '5', undefined]) {
			const run = vi.fn(async () => {
				throw failure;
			});
			const error = await retry(run, { attempts: 3, delay: () => answer as never }).catch(
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(RangeError);
			expect((error as Error).cause).toBe(failure);
			expect(run).toHaveBeenCalledTimes(1);
		}
	});
});
