import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	DEFAULT_AGING_MS,
	TimeoutError,
	createQueueDeadline,
	createQueueTicket,
	createRateLimiter,
	createSemaphore,
	isQueueTicket,
	type QueueTicket,
	type Semaphore,
} from '../../src/core/internal';
import { fastestRunMs, tick } from './helpers';

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(0);
});

afterEach(() => {
	vi.useRealTimers();
});

/**
 * `calls` logical calls, each sending `steps` requests one after the other through
 * `semaphore`, every request taking `ms`. Returns the order the requests ran in and the time
 * each call finished.
 */
function fanOut(
	semaphore: Semaphore,
	calls: number,
	steps: number,
	ms: number,
	withTickets: boolean,
): { order: string[]; finished: Map<number, number>; done: Promise<void> } {
	const order: string[] = [];
	const finished = new Map<number, number>();
	const runs: Promise<void>[] = [];
	for (let call = 0; call < calls; call++) {
		const ticket: QueueTicket | undefined = withTickets ? createQueueTicket() : undefined;
		runs.push(
			(async () => {
				for (let step = 0; step < steps; step++) {
					await semaphore.run(
						async () => {
							order.push(`${call}.${step}`);
							await new Promise<void>((resolve) => setTimeout(resolve, ms));
						},
						{ ticket },
					);
				}
				finished.set(call, Date.now());
			})(),
		);
	}
	return { order, finished, done: Promise.all(runs).then(() => undefined) };
}

describe('call-scoped order (tickets)', () => {
	it('a call keeps its place for its next request: calls finish one after the other', async () => {
		const semaphore = createSemaphore(1);
		const run = fanOut(semaphore, 5, 3, 100, true);
		await tick(10_000);
		await run.done;
		expect(run.order).toEqual([
			'0.0',
			'0.1',
			'0.2',
			'1.0',
			'1.1',
			'1.2',
			'2.0',
			'2.1',
			'2.2',
			'3.0',
			'3.1',
			'3.2',
			'4.0',
			'4.1',
			'4.2',
		]);
		// Each call is done three requests after the one before it. (A fake timer adds a
		// millisecond to each hand-over that the real `setImmediate` does not.)
		for (let call = 0; call < 5; call++) {
			expect(run.finished.get(call)).toBeGreaterThanOrEqual(300 * (call + 1));
			expect(run.finished.get(call)).toBeLessThan(300 * (call + 1) + 20);
		}
		expect(vi.getTimerCount()).toBe(0);
	});

	it('without tickets every request goes to the back: the calls finish together at the end', async () => {
		const semaphore = createSemaphore(1);
		const run = fanOut(semaphore, 5, 3, 100, false);
		await tick(10_000);
		await run.done;
		expect(run.order.slice(0, 6)).toEqual(['0.0', '1.0', '2.0', '3.0', '4.0', '0.1']);
		expect(run.finished.get(0)).toBe(1_100);
	});

	it('serves the calls of one priority in the order the semaphore first saw them', async () => {
		const semaphore = createSemaphore(1);
		const log: string[] = [];
		const early = createQueueTicket();
		const late = createQueueTicket();
		let release!: () => void;
		const blocker = semaphore.run(() => new Promise<void>((resolve) => (release = resolve)));
		const waits = [
			semaphore.run(async () => void log.push('early-1'), { ticket: early }),
			semaphore.run(async () => void log.push('late-1'), { ticket: late }),
			semaphore.run(async () => void log.push('early-2'), { ticket: early }),
			semaphore.run(async () => void log.push('loose'), {}),
		];
		release();
		await tick(10);
		await Promise.all([blocker, ...waits]);
		expect(log).toEqual(['early-1', 'early-2', 'late-1', 'loose']);
	});

	it('priority still wins over a call seen earlier', async () => {
		const semaphore = createSemaphore(1);
		const log: string[] = [];
		const ticket = createQueueTicket();
		let release!: () => void;
		const blocker = semaphore.run(() => new Promise<void>((resolve) => (release = resolve)), {
			ticket,
		});
		const waits = [
			semaphore.run(async () => void log.push('follow-up'), { priority: 1, ticket }),
			semaphore.run(async () => void log.push('high'), { priority: 0 }),
		];
		release();
		await tick(10);
		await Promise.all([blocker, ...waits]);
		expect(log).toEqual(['high', 'follow-up']);
	});

	it('the rate limiter orders by call as well', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 100, marginMs: 0 });
		const log: string[] = [];
		const a = createQueueTicket();
		const b = createQueueTicket();
		await limiter.acquire();
		const turns = [
			limiter.acquire({ ticket: a }).then(() => log.push('a-1')),
			limiter.acquire({ ticket: b }).then(() => log.push('b-1')),
			limiter.acquire({ ticket: a }).then(() => log.push('a-2')),
		];
		await tick(1_000);
		await Promise.all(turns);
		expect(log).toEqual(['a-1', 'a-2', 'b-1']);
	});

	it('a ticket is a frozen object every queue recognises; anything else is refused', async () => {
		const ticket = createQueueTicket();
		expect(Object.isFrozen(ticket)).toBe(true);
		expect(isQueueTicket(ticket)).toBe(true);
		expect(isQueueTicket({})).toBe(false);
		expect(isQueueTicket(null)).toBe(false);
		const semaphore = createSemaphore(1);
		expect(() => semaphore.run(async () => 1, { ticket: {} as QueueTicket })).toThrow(TypeError);
		expect(() => semaphore.run(async () => 1, { priority: Number.NaN })).toThrow(RangeError);
		expect(() => semaphore.run(async () => 1, 'high' as never)).toThrow(TypeError);
		const limiter = createRateLimiter({ minIntervalMs: 10 });
		expect(() => limiter.acquire(Number.NaN)).toThrow(RangeError);
	});
});

describe('aging: the bound on being passed over', () => {
	it('a low waiter gets a turn once it has been passed over for agingMs, however steady the high stream', async () => {
		const semaphore = createSemaphore(1);
		// The slot is taken before the low one asks, else it would run at once, passed over by nobody.
		const blocker = semaphore.run(() => new Promise<void>((resolve) => setTimeout(resolve, 150)), 0);
		const served: string[] = [];
		let lowAt = -1;
		const low = semaphore.run(async () => {
			lowAt = Date.now();
			served.push('low');
		}, 2);
		// A high request every 100 ms, each taking 150 ms: the queue of high never empties.
		const highs: Promise<void>[] = [];
		for (let index = 0; index < 300; index++) {
			setTimeout(() => {
				highs.push(
					semaphore.run(async () => {
						served.push('high');
						await new Promise<void>((resolve) => setTimeout(resolve, 150));
					}, 0),
				);
			}, index * 100);
		}
		await tick(60_000);
		await low;
		// Passed over from the first high turn (150 ms) for agingMs, then the one request in the slot.
		expect(served[0]).toBe('high');
		expect(lowAt).toBeGreaterThanOrEqual(DEFAULT_AGING_MS);
		expect(lowAt).toBeLessThanOrEqual(DEFAULT_AGING_MS + 2 * 150);
		await Promise.all([blocker, ...highs]);
	});

	it('the default aging bound is ten seconds', () => {
		expect(DEFAULT_AGING_MS).toBe(10_000);
	});

	it('is passed over without a bound when aging is off', async () => {
		const semaphore = createSemaphore(1, { agingMs: false });
		let release!: () => void;
		const blocker = semaphore.run(() => new Promise<void>((resolve) => (release = resolve)), 0);
		let lowDone = false;
		const low = semaphore.run(async () => {
			lowDone = true;
		}, 2);
		const stream: Promise<void>[] = [];
		function more(left: number): void {
			if (left === 0) return;
			stream.push(
				semaphore.run(async () => {
					await new Promise<void>((resolve) => setTimeout(resolve, 100));
					more(left - 1);
				}, 0),
			);
		}
		more(400);
		release();
		await tick(30_000);
		expect(lowDone).toBe(false);
		await tick(20_000);
		await Promise.all([blocker, low, ...stream]);
		expect(lowDone).toBe(true);
	});

	it('the rate limiter ages as well, after the configured time', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 100, marginMs: 0, agingMs: 1_000 });
		await limiter.acquire(0);
		let lowAt = -1;
		const low = limiter.acquire(2).then(() => {
			lowAt = Date.now();
		});
		const highs: Promise<void>[] = [];
		for (let index = 0; index < 50; index++) highs.push(limiter.acquire(0));
		await tick(10_000);
		await Promise.all([low, ...highs]);
		// Passed over from the first high turn (100 ms) for 1 000 ms, then the next turn.
		expect(lowAt).toBeGreaterThanOrEqual(1_000);
		expect(lowAt).toBeLessThanOrEqual(1_200);
	});

	it('the rate limiter ages after ten seconds when no agingMs is given', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 100, marginMs: 0 });
		await limiter.acquire(0);
		let lowAt = -1;
		const low = limiter.acquire(2).then(() => {
			lowAt = Date.now();
		});
		const highs = Array.from({ length: 400 }, () => limiter.acquire(0));
		await tick(60_000);
		await Promise.all([low, ...highs]);
		expect(lowAt).toBeGreaterThanOrEqual(DEFAULT_AGING_MS);
		expect(lowAt).toBeLessThanOrEqual(DEFAULT_AGING_MS + 200);
	});

	it('refuses an agingMs that is not a positive number or false', () => {
		for (const agingMs of [0, -1, Number.NaN, '10', null]) {
			expect(() => createSemaphore(1, { agingMs: agingMs as never })).toThrow(ConfigError);
			expect(() => createRateLimiter({ minIntervalMs: 1, agingMs: agingMs as never })).toThrow(
				ConfigError,
			);
		}
		expect(() => createSemaphore(1, 5 as never)).toThrow(ConfigError);
	});
});

describe('queue deadlines', () => {
	it('a semaphore waiter that is not served in time rejects with a queued TimeoutError and never runs', async () => {
		const semaphore = createSemaphore(1);
		let release!: () => void;
		const blocker = semaphore.run(() => new Promise<void>((resolve) => (release = resolve)));
		let ran = false;
		const deadline = createQueueDeadline(1_000, { provider: 'test', subject: 'lookup' });
		const waiting = semaphore
			.run(
				async () => {
					ran = true;
				},
				{ deadline },
			)
			.catch((error: unknown) => error);
		await tick(999);
		expect(ran).toBe(false);
		await tick(1);
		const error = await waiting;
		expect(error).toBeInstanceOf(TimeoutError);
		expect(error).toMatchObject({ queued: true, timeoutMs: 1_000, provider: 'test' });
		expect((error as Error).message).toBe(
			'test: lookup not sent within 1000 ms: it was still waiting for its turn',
		);
		release();
		await blocker;
		await tick(0);
		expect(ran).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a waiter served in time clears its deadline', async () => {
		const semaphore = createSemaphore(1);
		let release!: () => void;
		const blocker = semaphore.run(() => new Promise<void>((resolve) => (release = resolve)));
		const served = semaphore.run(async () => 'served', { deadline: createQueueDeadline(1_000) });
		await tick(500);
		release();
		await blocker;
		expect(await served).toBe('served');
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a deadline already spent rejects at once; a free slot within the deadline runs at once', async () => {
		const semaphore = createSemaphore(1);
		const spent = createQueueDeadline(10);
		await tick(10);
		await expect(semaphore.run(async () => 1, { deadline: spent })).rejects.toMatchObject({
			queued: true,
		});
		await expect(semaphore.run(async () => 2, { deadline: createQueueDeadline(10) })).resolves.toBe(2);
	});

	it('a rate limiter waiter is taken out of the queue at its deadline, and the timer with it', async () => {
		const limiter = createRateLimiter({ minIntervalMs: 5_000, marginMs: 0 });
		await limiter.acquire();
		const late = limiter
			.acquire({ deadline: createQueueDeadline(1_000) })
			.catch((error: unknown) => error);
		await tick(1_000);
		expect(await late).toMatchObject({ name: 'TimeoutError', queued: true });
		// The pump's timer for the spacing went with the last waiter.
		expect(vi.getTimerCount()).toBe(0);
		// The next waiter is not held behind the withdrawn one.
		const next = limiter.acquire();
		await tick(4_000);
		await next;
	});

	it('a deadline is measured on the monotonic clock', async () => {
		vi.setSystemTime(10_000_000);
		const deadline = createQueueDeadline(1_000);
		await tick(400);
		vi.setSystemTime(Date.now() - 3_600_000);
		expect(deadline.remainingMs()).toBe(600);
	});

	it('refuses a bound that is not a positive number', () => {
		for (const ms of [0, -1, Number.NaN, '5', undefined]) {
			expect(() => createQueueDeadline(ms as never)).toThrow(RangeError);
		}
		expect(createQueueDeadline(Number.POSITIVE_INFINITY).remainingMs()).toBe(Number.POSITIVE_INFINITY);
	});

	it('a TimeoutError of a request that was sent is not queued', () => {
		expect(new TimeoutError('x', { timeoutMs: 5 }).queued).toBe(false);
	});
});

describe('queue cost', () => {
	it('enqueues and drains tens of thousands of waiters of mixed priority in well under a second', async () => {
		vi.useRealTimers();
		async function drain(): Promise<void> {
			const semaphore = createSemaphore(1, { agingMs: false });
			let release!: () => void;
			const blocker = semaphore.run(() => new Promise<void>((resolve) => (release = resolve)));
			const all: Promise<void>[] = [];
			// The most urgent last: a sorted array shifted every insert to the front.
			for (let index = 0; index < 40_000; index++) {
				for (const priority of [2, 1, 0]) all.push(semaphore.run(async () => undefined, priority));
			}
			release();
			await blocker;
			await Promise.all(all);
		}
		// A sorted array took 13 s to enqueue these; a heap per priority takes milliseconds. The
		// bound is loose for slow CI machines.
		expect(await fastestRunMs(drain, 3_000)).toBeLessThan(3_000);
	}, 30_000);
});
