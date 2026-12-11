import { afterEach, describe, expect, it, vi } from 'vitest';
import { platformTurns, rejectionOf, settle, unhandledRejectionsOf } from './helpers';

afterEach(() => {
	vi.useRealTimers();
});

describe('test helpers', () => {
	it('unhandledRejectionsOf reports a rejection nobody handled, under driven timers too', async () => {
		// The runner's own listener would fail the file on the planted rejection; it is put back
		// before the test ends.
		const runnerListeners = process.listeners('unhandledRejection');
		process.removeAllListeners('unhandledRejection');
		const planted = new Error('planted');
		try {
			vi.useFakeTimers();
			const reported = await unhandledRejectionsOf(() => {
				void Promise.reject(planted);
			});
			expect(reported).toEqual([planted]);
			expect(await unhandledRejectionsOf(() => Promise.reject(planted).catch(() => {}))).toEqual([]);
		} finally {
			for (const listener of runnerListeners) process.on('unhandledRejection', listener);
		}
	});

	it('platformTurns runs on the platform queue while driven timers are installed', async () => {
		vi.useFakeTimers();
		let done = false;
		void platformTurns().then(() => {
			done = true;
		});
		await platformTurns(3);
		expect(done).toBe(true);
	});

	it('rejectionOf fails on a resolved promise; settle tells the two outcomes apart', async () => {
		await expect(rejectionOf(Promise.resolve(1))).rejects.toThrow('expected a rejection');
		const error = new Error('no');
		expect(await rejectionOf(Promise.reject(error))).toBe(error);
		expect(await settle(Promise.resolve(2))).toEqual({ ok: true, value: 2 });
		expect(await settle(Promise.reject(error))).toEqual({ ok: false, error });
	});
});
