import { createClock, remainingMs, type Countdown } from './clock';
import { assertKnownFields, configFailure } from './config';
import { ConfigError } from './errors';
import { resolvePlace, type QueuePlace } from './queue';
import { MAX_TIMER_MS } from './timeout';
import { armDeadline, createWaitQueue, resolveAgingMs } from './wait-queue';

export interface Semaphore {
	/**
	 * Runs `task` once a slot is free and releases the slot when it settles. Waiters are served
	 * by ascending priority (`place`, or its `priority`; default 0); within one priority by the
	 * call their `ticket` belongs to (the call this semaphore saw first goes first), then first
	 * come first served. A priority passed over for `agingMs` gets the next slot (see
	 * `SemaphoreOptions`).
	 *
	 * A slot freed by a task that carried a ticket is handed on one macrotask later, not at
	 * once: the call that just got its answer sends its next request within the same
	 * macrotask, and that request is then in line in time to take the slot.
	 *
	 * With a `deadline`, a task that has not got its slot when the deadline is spent is taken
	 * out of the queue and rejects with the deadline's `TimeoutError`, without running.
	 */
	run<T>(task: () => Promise<T>, place?: number | QueuePlace): Promise<T>;
	/** No slot is handed out for `ms` from now (the longer of this and a pause already in
	 *  force); a task that arrives meanwhile queues even when a slot is free. Running tasks are
	 *  not touched. Measured on a monotonic clock: a change of the system clock never makes the
	 *  pause longer than `ms`. */
	pause(ms: number): void;
}

export interface SemaphoreOptions {
	/** A priority that has waiters and has seen others get a slot ahead of it for this long
	 *  gets the next free slot, whatever waits above it. Default `DEFAULT_AGING_MS` (10 000 ms);
	 *  a positive number, or `false` for strict priority (a task of a lower priority then waits
	 *  for as long as higher ones keep arriving). */
	agingMs?: number | false | undefined;
}

interface Waiter {
	start(): void;
}

/** Runs `callback` once the microtasks queued so far have run: `setImmediate` where the runtime
 *  has it (Node, React Native), else a zero timer (browsers, where it takes a few ms). */
function nextMacrotask(callback: () => void): void {
	const immediate = (globalThis as { setImmediate?: (callback: () => void) => unknown }).setImmediate;
	if (typeof immediate === 'function') immediate(callback);
	else setTimeout(callback, 0);
}

/** At most `concurrency` tasks at once. `createSemaphore(1)` is the serial gate. Put it around
 *  the single request, not around a caller's loop: one logical lookup may fan out several. */
export function createSemaphore(concurrency: number, options?: SemaphoreOptions): Semaphore {
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new ConfigError(`\`concurrency\` must be a positive integer, got ${String(concurrency)}.`);
	}
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null || Array.isArray(options)) {
			throw new ConfigError('the semaphore options must be an object.');
		}
		assertKnownFields(configFailure(), '', options, ['agingMs']);
	}
	const agingMs = resolveAgingMs(options?.agingMs, '');

	const clock = createClock();
	let active = 0;
	let paused: Countdown | undefined;
	const queue = createWaitQueue<Waiter>(agingMs);
	/** Armed for the end of a pause while tasks wait. */
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** Set while a slot is held back one macrotask for a ticketed call's next request. */
	let handover = false;

	function stopTimer(): void {
		if (timer === undefined) return;
		clearTimeout(timer);
		timer = undefined;
	}

	// Slots are handed out here only, in queue order: a newcomer that found a slot free while
	// others wait would otherwise overtake them.
	function pump(): void {
		if (handover || timer !== undefined) return;
		while (active < concurrency && queue.size > 0) {
			const now = clock.now();
			const wait = remainingMs(paused, now);
			if (wait > 0) {
				// Measured afresh on every wake: a timer cut to the platform's longest, or one that
				// fires a moment early, only leads to another one.
				timer = setTimeout(
					() => {
						timer = undefined;
						pump();
					},
					Math.min(Math.ceil(wait), MAX_TIMER_MS),
				);
				return;
			}
			const next = queue.shift(now) as Waiter;
			active++;
			next.start();
		}
	}

	function release(ticketed: boolean): void {
		active--;
		if (ticketed && queue.size > 0 && !handover) {
			handover = true;
			nextMacrotask(() => {
				handover = false;
				pump();
			});
			return;
		}
		pump();
	}

	async function execute<T>(task: () => Promise<T>, ticketed: boolean): Promise<T> {
		try {
			// A task that throws before it returns a promise has to reject: thrown on this stack, it
			// would release the slot here and start the next waiter one level deeper, and some
			// thousand such waiters overflow the stack.
			return await (async () => task())();
		} finally {
			release(ticketed);
		}
	}

	function run<T>(task: () => Promise<T>, place?: number | QueuePlace): Promise<T> {
		const { priority, ticket, deadline } = resolvePlace(place);
		const ticketed = ticket !== undefined;
		return new Promise<T>((resolve, reject) => {
			if (deadline !== undefined && !(deadline.remainingMs() > 0)) {
				reject(deadline.error());
				return;
			}
			if (
				active < concurrency &&
				queue.size === 0 &&
				!handover &&
				!(remainingMs(paused, clock.now()) > 0)
			) {
				queue.see(ticket);
				active++;
				execute(task, ticketed).then(resolve, reject);
				return;
			}
			let disarm: (() => void) | undefined;
			const entry = queue.push(
				{
					start() {
						disarm?.();
						execute(task, ticketed).then(resolve, reject);
					},
				},
				priority,
				ticket,
			);
			if (deadline !== undefined) {
				disarm = armDeadline(queue, entry, deadline, () => {
					reject(deadline.error());
					// No timer outlives the last waiter.
					if (queue.size === 0) stopTimer();
				});
			}
			pump();
		});
	}

	function pause(ms: number): void {
		if (!(ms > 0)) return;
		const now = clock.now();
		if (ms > remainingMs(paused, now)) paused = { at: now, ms };
		// Re-armed for the new mark, so one timer of the right length is pending.
		stopTimer();
		pump();
	}

	return { run, pause };
}
