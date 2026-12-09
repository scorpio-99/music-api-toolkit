import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIMEOUT_MS, TimeoutError, sleep, withTimeout } from '../../src/core/index';
import { deferred } from './helpers';

describe('timeout', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("resolves with the work's value and clears the timer", async () => {
		await expect(withTimeout(1000, async () => 'done')).resolves.toBe('done');
		expect(vi.getTimerCount()).toBe(0);
	});

	it('rejects with TimeoutError at the deadline', async () => {
		const result = withTimeout(1000, () => new Promise<never>(() => {}), { provider: 'musicbrainz' });
		const settled = vi.fn();
		result.then(settled, settled);

		await vi.advanceTimersByTimeAsync(999);
		expect(settled).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);

		const error = settled.mock.calls[0]?.[0] as TimeoutError;
		expect(error).toBeInstanceOf(TimeoutError);
		expect(error.timeoutMs).toBe(1000);
		expect(error.provider).toBe('musicbrainz');
		expect(error.message).toContain('1000');
	});

	it('aborts the signal at the deadline', async () => {
		let seen: AbortSignal | undefined;
		const result = withTimeout(500, (signal) => {
			seen = signal;
			return new Promise<never>(() => {});
		});
		result.catch(() => {});
		expect(seen?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(500);
		expect(seen?.aborted).toBe(true);
	});

	it('rejects even when the work ignores the signal', async () => {
		const work = deferred<string>();
		const result = withTimeout(200, () => work.promise);
		const outcome = expect(result).rejects.toBeInstanceOf(TimeoutError);
		await vi.advanceTimersByTimeAsync(200);
		await outcome;
	});

	it('passes a rejection through and clears the timer', async () => {
		const failure = new Error('boom');
		await expect(withTimeout(1000, async () => Promise.reject(failure))).rejects.toBe(failure);
		expect(vi.getTimerCount()).toBe(0);

		// A work function that throws before it returns a promise is passed through as well.
		const thrown = new Error('sync');
		await expect(
			withTimeout(1000, () => {
				throw thrown;
			}),
		).rejects.toBe(thrown);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a late settle after the deadline changes nothing', async () => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			const late = deferred<string>();
			const first = withTimeout(100, () => late.promise);
			const firstOutcome = expect(first).rejects.toBeInstanceOf(TimeoutError);
			await vi.advanceTimersByTimeAsync(100);
			await firstOutcome;
			late.reject(new Error('too late'));

			const lateValue = deferred<string>();
			const second = withTimeout(100, () => lateValue.promise);
			const secondOutcome = expect(second).rejects.toBeInstanceOf(TimeoutError);
			await vi.advanceTimersByTimeAsync(100);
			lateValue.resolve('too late');
			await secondOutcome;

			// Unhandled rejections are reported on a macrotask.
			vi.useRealTimers();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});

	it('sleep resolves after the given time, not before', async () => {
		const done = vi.fn();
		void sleep(300).then(done);
		await vi.advanceTimersByTimeAsync(299);
		expect(done).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('the default budget is fifteen seconds', () => {
		expect(DEFAULT_TIMEOUT_MS).toBe(15_000);
	});
});
