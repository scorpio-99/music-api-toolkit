import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_BACKOFF_MAX_DELAY_MS,
	backoffDelay,
	parseRetryAfter,
	retryAfterExceeds,
} from '../../src/core/index';

describe('back-off arithmetic', () => {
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
		expect(backoffDelay(1, { baseDelayMs: 100 })).toBe(200);
	});

	it('backoffDelay caps base and Retry-After', () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		expect(backoffDelay(10)).toBe(10_000);
		expect(backoffDelay(0, { retryAfterMs: 60_000 })).toBe(10_000);
		expect(backoffDelay(0, { retryAfterMs: 60_000, maxDelayMs: 30_000 })).toBe(30_000);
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

	it('retryAfterExceeds compares with the cap, the default one included', () => {
		expect(retryAfterExceeds(undefined)).toBe(false);
		expect(retryAfterExceeds(DEFAULT_BACKOFF_MAX_DELAY_MS)).toBe(false);
		expect(retryAfterExceeds(DEFAULT_BACKOFF_MAX_DELAY_MS + 1)).toBe(true);
		expect(retryAfterExceeds(5000, 4999)).toBe(true);
		expect(retryAfterExceeds(1e23, 3_600_000)).toBe(true);
	});

	it('backoffDelay takes its jitter from the injected random', () => {
		const spy = vi.spyOn(Math, 'random');
		expect(backoffDelay(0, { random: () => 0.5 })).toBe(750);
		expect(backoffDelay(1, { random: () => 0, jitterMs: 100 })).toBe(1000);
		expect(backoffDelay(0, { retryAfterMs: 1200, random: () => 0.25, jitterMs: 400 })).toBe(1300);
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
});

describe('back-off figures that are no duration', () => {
	it('backoffDelay refuses an attempt that is not a count and figures that are not durations', () => {
		for (const attempt of [-1, 1.5, Number.NaN]) expect(() => backoffDelay(attempt)).toThrow(RangeError);
		for (const options of [
			{ baseDelayMs: Number.NaN },
			{ baseDelayMs: -1 },
			{ maxDelayMs: Number.POSITIVE_INFINITY },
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
		expect(
			backoffDelay(0, { retryAfterMs: Number.POSITIVE_INFINITY, maxDelayMs: 9_000, jitterMs: 0 }),
		).toBe(9_000);
	});
});
