import { createClock, remainingMs, type Countdown } from './clock';
import { ConfigError } from './errors';
import { sleep } from './timeout';

export interface Semaphore {
	/** Runs `task` once a slot is free and releases the slot when it settles. Waiters are
	 *  served by ascending `priority` (default 0), first come first served within one. */
	run<T>(task: () => Promise<T>, priority?: number): Promise<T>;
	/** Holds back, for `ms` from now (the longer of this and a pause already in force), every
	 *  task that gets its slot from now on. Running tasks are not touched, and neither is a task
	 *  that already holds a slot and is waiting out an earlier pause. A change of the system
	 *  clock never makes the pause longer than `ms`. */
	pause(ms: number): void;
}

interface Waiter {
	priority: number;
	start(): void;
}

/** At most `concurrency` tasks at once. `createSemaphore(1)` is the serial gate. Put it around
 *  the single request, not around a caller's loop: one logical lookup may fan out several. */
export function createSemaphore(concurrency: number): Semaphore {
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new ConfigError(`\`concurrency\` must be a positive integer, got ${String(concurrency)}.`);
	}

	const clock = createClock();
	let active = 0;
	let paused: Countdown | undefined;
	/** Sorted by priority, arrival order within one. */
	const queue: Waiter[] = [];

	function release(): void {
		// The slot goes to the next waiter directly and `active` stays as it is: counting down
		// and up again would let a newcomer take the slot ahead of the queue.
		const next = queue.shift();
		if (next) next.start();
		else active--;
	}

	async function execute<T>(task: () => Promise<T>): Promise<T> {
		try {
			// Waited out while HOLDING the slot, which is what keeps the queue behind it waiting
			// too. The pause in force when the task got its slot, not a later one: a pause set
			// during this wait is for the tasks that follow. Measured again after each sleep,
			// because a timer may fire a moment early.
			const pause = paused;
			for (
				let wait = remainingMs(pause, clock.now());
				wait > 0;
				wait = remainingMs(pause, clock.now())
			) {
				await sleep(Math.ceil(wait));
			}
			return await task();
		} finally {
			release();
		}
	}

	function run<T>(task: () => Promise<T>, priority = 0): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			function start(): void {
				execute(task).then(resolve, reject);
			}
			if (active < concurrency) {
				active++;
				start();
				return;
			}
			let index = queue.length;
			while (index > 0 && (queue[index - 1] as Waiter).priority > priority) index--;
			queue.splice(index, 0, { priority, start });
		});
	}

	function pause(ms: number): void {
		if (!(ms > 0)) return;
		const now = clock.now();
		if (ms > remainingMs(paused, now)) paused = { at: now, ms };
	}

	return { run, pause };
}
