import { describe, expect, it, vi } from 'vitest';
import { mapWithConcurrency } from '../../src/core/internal';
import { deferred, flush, type Deferred } from './helpers';

describe('mapWithConcurrency', () => {
	it('keeps input order whatever the completion order', async () => {
		const gates = new Map<string, Deferred<string>>();
		const result = mapWithConcurrency(['a', 'b', 'c'], 3, (item) => {
			const gate = deferred<string>();
			gates.set(item, gate);
			return gate.promise;
		});
		await flush();
		gates.get('c')?.resolve('C');
		gates.get('a')?.resolve('A');
		gates.get('b')?.resolve('B');
		expect(await result).toEqual(['A', 'B', 'C']);
	});

	it('never runs more than the limit at once', async () => {
		let running = 0;
		let peak = 0;
		const items = Array.from({ length: 10 }, (_, index) => index);
		const results = await mapWithConcurrency(items, 3, async (item) => {
			running++;
			peak = Math.max(peak, running);
			await flush();
			running--;
			return item * 2;
		});
		expect(peak).toBe(3);
		expect(results).toEqual(items.map((item) => item * 2));
	});

	it('an empty list resolves to an empty array without calling the task', async () => {
		const task = vi.fn(async () => 1);
		expect(await mapWithConcurrency([], 4, task)).toEqual([]);
		expect(task).not.toHaveBeenCalled();
	});

	it('a limit below one runs one at a time', async () => {
		for (const limit of [0, -3, 0.5, Number.NaN]) {
			let running = 0;
			let peak = 0;
			const results = await mapWithConcurrency([1, 2, 3], limit, async (item) => {
				running++;
				peak = Math.max(peak, running);
				await flush();
				running--;
				return item;
			});
			expect(peak).toBe(1);
			expect(results).toEqual([1, 2, 3]);
		}
	});

	it('a rejection rejects the call', async () => {
		const failure = new Error('boom');
		const task = vi.fn(async (item: number) => {
			await flush();
			if (item === 2) throw failure;
			return item;
		});
		await expect(mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, task)).rejects.toBe(failure);
		// The other worker finishes the item it holds and takes no further one.
		await flush();
		expect(task.mock.calls.map(([item]) => item)).toEqual([1, 2, 3]);
	});

	it('the task receives the item and its index', async () => {
		const task = vi.fn(async (item: string, index: number) => `${index}:${item}`);
		expect(await mapWithConcurrency(['a', 'b', 'c'], 2, task)).toEqual(['0:a', '1:b', '2:c']);
		expect(task.mock.calls).toEqual([
			['a', 0],
			['b', 1],
			['c', 2],
		]);
	});
});
