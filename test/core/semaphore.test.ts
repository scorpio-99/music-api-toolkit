import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, createSemaphore, type Semaphore } from '../../src/core/index';
import { deferred, flush, type Deferred } from './helpers';

interface Held {
	result: Promise<string>;
	gate: Deferred<string>;
	started: boolean;
}

/** Queues a task that stays running until its gate is settled. */
function hold(semaphore: Semaphore, name: string, log: string[], priority?: number): Held {
	const gate = deferred<string>();
	const held: Held = { gate, started: false, result: Promise.resolve('') };
	held.result = semaphore.run(() => {
		held.started = true;
		log.push(name);
		return gate.promise;
	}, priority);
	return held;
}

describe('semaphore', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('runs at most N tasks at once', async () => {
		const semaphore = createSemaphore(3);
		const log: string[] = [];
		const tasks = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => hold(semaphore, name, log));
		await flush();
		expect(tasks.map((task) => task.started)).toEqual([true, true, true, false, false, false]);

		tasks[0]?.gate.resolve('a');
		await flush();
		expect(tasks.filter((task) => task.started)).toHaveLength(4);

		tasks[1]?.gate.resolve('b');
		tasks[2]?.gate.resolve('c');
		await flush();
		expect(tasks.every((task) => task.started)).toBe(true);
		for (const task of tasks.slice(3)) task.gate.resolve('x');
		expect(await Promise.all(tasks.map((task) => task.result))).toEqual(['a', 'b', 'c', 'x', 'x', 'x']);
	});

	it('a freed slot goes to the lowest priority number first', async () => {
		const semaphore = createSemaphore(1);
		const log: string[] = [];
		const running = hold(semaphore, 'running', log);
		const background = hold(semaphore, 'background', log, 2);
		const normal = hold(semaphore, 'normal', log, 1);
		const urgent = hold(semaphore, 'urgent', log, 0);
		for (const task of [running, urgent, normal, background]) {
			task.gate.resolve('');
			await task.result;
		}
		expect(log).toEqual(['running', 'urgent', 'normal', 'background']);
	});

	it('first come first served within a priority', async () => {
		const semaphore = createSemaphore(1);
		const log: string[] = [];
		const tasks = [
			hold(semaphore, 'running', log),
			hold(semaphore, 'low-1', log, 5),
			hold(semaphore, 'high-1', log, 1),
			hold(semaphore, 'low-2', log, 5),
			hold(semaphore, 'high-2', log, 1),
			hold(semaphore, 'default', log),
		];
		for (const task of tasks) task.gate.resolve('');
		await Promise.all(tasks.map((task) => task.result));
		expect(log).toEqual(['running', 'default', 'high-1', 'high-2', 'low-1', 'low-2']);
	});

	it('a rejecting task frees its slot and its error reaches the caller', async () => {
		const semaphore = createSemaphore(1);
		const failure = new Error('boom');
		const failed = semaphore.run(async () => Promise.reject(failure));
		const next = semaphore.run(async () => 'next');
		await expect(failed).rejects.toBe(failure);
		await expect(next).resolves.toBe('next');

		// A task that throws before returning a promise frees its slot as well.
		const thrown = semaphore.run((): Promise<string> => {
			throw failure;
		});
		await expect(thrown).rejects.toBe(failure);
		await expect(semaphore.run(async () => 'after')).resolves.toBe('after');
	});

	it('20,000 queued tasks that throw synchronously all run, and each caller gets its own error', async () => {
		for (const slots of [1, 6]) {
			const semaphore = createSemaphore(slots);
			const blockers = Array.from({ length: slots }, () => deferred());
			const blocked = blockers.map((gate) => semaphore.run(() => gate.promise));
			let ran = 0;
			let ownErrors = 0;
			const waiters = Array.from({ length: 20_000 }, (_, index) => {
				const failure = new Error(String(index));
				const result = semaphore.run((): Promise<void> => {
					ran++;
					throw failure;
				});
				return result.catch((error: unknown) => {
					if (error === failure) ownErrors++;
				});
			});
			for (const gate of blockers) gate.resolve();
			await Promise.all([...blocked, ...waiters]);
			expect({ ran, ownErrors }).toEqual({ ran: 20_000, ownErrors: 20_000 });
		}
	});

	it('a newcomer does not overtake a waiter when a slot frees', async () => {
		const semaphore = createSemaphore(1);
		const log: string[] = [];
		const running = hold(semaphore, 'running', log);
		const waiter = hold(semaphore, 'waiter', log);

		// The newcomer arrives in the very turn the slot frees.
		const result = running.result.then(() => hold(semaphore, 'newcomer', log));
		running.gate.resolve('');
		const newcomer = await result;
		await flush();
		expect(log).toEqual(['running', 'waiter']);
		expect(newcomer.started).toBe(false);

		waiter.gate.resolve('');
		await flush();
		expect(log).toEqual(['running', 'waiter', 'newcomer']);
		newcomer.gate.resolve('');
	});

	it('pause delays tasks that have not started', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(10_000);
		const semaphore = createSemaphore(2);
		semaphore.pause(1000);
		const starts: number[] = [];
		const task = async () => {
			starts.push(Date.now());
		};
		const all = Promise.all([semaphore.run(task), semaphore.run(task), semaphore.run(task)]);
		await vi.advanceTimersByTimeAsync(999);
		expect(starts).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		await all;
		expect(starts).toEqual([11_000, 11_000, 11_000]);

		// Once the pause is over nothing is delayed, and a non-positive pause is none.
		semaphore.pause(0);
		semaphore.pause(-5);
		await semaphore.run(task);
		expect(starts[3]).toBe(11_000);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('pause does not touch a running task', async () => {
		vi.useFakeTimers();
		const semaphore = createSemaphore(1);
		const log: string[] = [];
		const running = hold(semaphore, 'running', log);
		semaphore.pause(5000);
		running.gate.resolve('done');
		await expect(running.result).resolves.toBe('done');
	});

	it('no slot is handed out during a pause: one set while tasks wait holds them all', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const semaphore = createSemaphore(1);
		const starts: [string, number][] = [];
		const task = (name: string) => async () => {
			starts.push([name, Date.now()]);
		};
		semaphore.pause(1000);
		const first = semaphore.run(task('first'));
		const second = semaphore.run(task('second'));
		await vi.advanceTimersByTimeAsync(500);
		expect(starts).toEqual([]);

		// The slot is handed out when the latest pause ends, not when the earlier one did: the
		// decision who goes is made at the moment someone can go.
		semaphore.pause(2000);
		await vi.advanceTimersByTimeAsync(1999);
		expect(starts).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		await Promise.all([first, second]);
		expect(starts).toEqual([
			['first', 2500],
			['second', 2500],
		]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a higher priority that arrives during a pause goes first when it ends', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const semaphore = createSemaphore(1);
		const log: string[] = [];
		semaphore.pause(1000);
		const low = semaphore.run(async () => {
			log.push('low');
		}, 2);
		await vi.advanceTimersByTimeAsync(500);
		const high = semaphore.run(async () => {
			log.push('high');
		}, 0);
		await vi.advanceTimersByTimeAsync(500);
		await Promise.all([low, high]);
		expect(log).toEqual(['high', 'low']);
	});

	it('a longer pause wins over a shorter later one', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const semaphore = createSemaphore(1);
		semaphore.pause(1000);
		semaphore.pause(100);
		let startedAt = -1;
		const result = semaphore.run(async () => {
			startedAt = Date.now();
		});
		await vi.advanceTimersByTimeAsync(100);
		expect(startedAt).toBe(-1);
		await vi.advanceTimersByTimeAsync(900);
		await result;
		expect(startedAt).toBe(1000);
	});

	it('createSemaphore(0) and non-integers throw ConfigError', () => {
		for (const concurrency of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => createSemaphore(concurrency)).toThrow(ConfigError);
		}
	});

	it('createSemaphore(1) runs tasks strictly one after another', async () => {
		const semaphore = createSemaphore(1);
		let running = 0;
		let peak = 0;
		const order: number[] = [];
		const task = (id: number) => async () => {
			running++;
			peak = Math.max(peak, running);
			await flush();
			order.push(id);
			running--;
			return id;
		};
		const results = await Promise.all([1, 2, 3, 4].map((id) => semaphore.run(task(id))));
		expect(results).toEqual([1, 2, 3, 4]);
		expect(order).toEqual([1, 2, 3, 4]);
		expect(peak).toBe(1);
	});

	it('two semaphores are independent', async () => {
		vi.useFakeTimers();
		const one = createSemaphore(1);
		const two = createSemaphore(1);
		const log: string[] = [];
		const blocked = hold(one, 'one', log);
		one.pause(60_000);
		await expect(two.run(async () => 'free')).resolves.toBe('free');
		blocked.gate.resolve('');
	});

	it('a system clock set back does not extend a pause', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(10_000_000);
		const semaphore = createSemaphore(1);
		semaphore.pause(1000);
		let started = false;
		const task = semaphore.run(async () => {
			started = true;
		});
		await vi.advanceTimersByTimeAsync(500);
		vi.setSystemTime(Date.now() - 3_600_000);
		await vi.advanceTimersByTimeAsync(499);
		expect(started).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(started).toBe(true);
		await task;

		// Set back BEFORE the task takes its slot: the wait is what is left of the pause.
		semaphore.pause(1000);
		vi.setSystemTime(Date.now() - 3_600_000);
		let second = false;
		const next = semaphore.run(async () => {
			second = true;
		});
		await vi.advanceTimersByTimeAsync(999);
		expect(second).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(second).toBe(true);
		await next;
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a pause longer than the longest platform timer is waited out in full', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const semaphore = createSemaphore(1);
		const thirtyDays = 30 * 24 * 3_600_000;
		semaphore.pause(thirtyDays);
		let started = false;
		const task = semaphore.run(async () => {
			started = true;
		});
		await vi.advanceTimersByTimeAsync(thirtyDays - 1);
		expect(started).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(started).toBe(true);
		await task;
	});
});
