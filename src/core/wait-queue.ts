import { elapsedMs, type Instant } from './clock';
import { ConfigError } from './errors';
import type { QueueDeadline, QueueTicket } from './queue';
import { MAX_TIMER_MS } from './timeout';

/** The default `agingMs` of the semaphore and the rate limiter. Long against the turns a busy
 *  queue hands out (a quarter second to a second), so priority decides nearly every turn, and
 *  short against a person waiting. */
export const DEFAULT_AGING_MS = 10_000;

/** A waiter as filed: its place and whether it still waits. */
export interface QueueEntry<W> {
	readonly item: W;
	readonly priority: number;
	/** Order of the call within the priority: the ticket's first sighting in this queue. */
	readonly call: number;
	/** Order of arrival, the tie-break within one call. */
	readonly arrival: number;
	/** `false` once served or withdrawn. */
	live: boolean;
}

interface Bucket<W> {
	readonly priority: number;
	/** A binary min-heap on (`call`, `arrival`); withdrawn entries are dropped when they surface. */
	readonly heap: QueueEntry<W>[];
	live: number;
	/** When another priority was first served while this one had waiters; cleared once it is
	 *  served itself. */
	passedOverSince: Instant | undefined;
}

export interface WaitQueue<W> {
	/** Live waiters. */
	readonly size: number;
	/** Notes `ticket` as seen now, also when its waiter is served without queueing: the call's
	 *  place is the moment the queue first met it, not the moment it first had to wait. */
	see(ticket: QueueTicket | undefined): void;
	push(item: W, priority: number, ticket: QueueTicket | undefined): QueueEntry<W>;
	/** The next waiter at `now`, taken out; `undefined` when none waits. */
	shift(now: Instant): W | undefined;
	/** Takes `entry` out if it still waits; `true` when it did. */
	withdraw(entry: QueueEntry<W>): boolean;
	/** Every waiter, taken out, in no particular order. */
	drain(): W[];
}

/** `agingMs` as an option: a positive number, or `false` for strict priority. */
export function resolveAgingMs(value: unknown, where: string): number | false {
	if (value === undefined) return DEFAULT_AGING_MS;
	if (value === false) return false;
	if (typeof value !== 'number' || !(value > 0)) {
		throw new ConfigError(
			`${where}\`agingMs\` must be a positive number or false, got ${typeof value === 'number' ? String(value) : typeof value}.`,
		);
	}
	return value;
}

function before<W>(a: QueueEntry<W>, b: QueueEntry<W>): boolean {
	return a.call < b.call || (a.call === b.call && a.arrival < b.arrival);
}

function siftUp<W>(heap: QueueEntry<W>[], index: number): void {
	const entry = heap[index] as QueueEntry<W>;
	let at = index;
	while (at > 0) {
		const parent = (at - 1) >> 1;
		const above = heap[parent] as QueueEntry<W>;
		if (!before(entry, above)) break;
		heap[at] = above;
		at = parent;
	}
	heap[at] = entry;
}

function popTop<W>(heap: QueueEntry<W>[]): QueueEntry<W> | undefined {
	const top = heap[0];
	const last = heap.pop();
	if (top === undefined || last === undefined || heap.length === 0) return top;
	let at = 0;
	for (;;) {
		const left = 2 * at + 1;
		if (left >= heap.length) break;
		const right = left + 1;
		const child =
			right < heap.length && before(heap[right] as QueueEntry<W>, heap[left] as QueueEntry<W>)
				? right
				: left;
		const below = heap[child] as QueueEntry<W>;
		if (!before(below, last)) break;
		heap[at] = below;
		at = child;
	}
	heap[at] = last;
	return top;
}

/**
 * The queue behind the semaphore and the rate limiter: per priority a heap ordered by call,
 * then arrival, so insertion and removal cost the logarithm of the waiters of that priority.
 *
 * Priority decides, with one bound (`agingMs`): a priority that has waiters and has seen
 * another one served ahead of it for `agingMs` gets the next turn, and its clock starts again
 * after it was served. A `low` waiter is therefore passed over for at most `agingMs` plus the
 * turns already handed out, however steady the stream of higher ones. `false` switches the
 * bound off (strict priority).
 */
export function createWaitQueue<W>(agingMs: number | false): WaitQueue<W> {
	const buckets = new Map<number, Bucket<W>>();
	/** The priorities with a bucket, ascending. Few in practice (three in every module). */
	const priorities: number[] = [];
	const calls = new WeakMap<QueueTicket, number>();
	let nextCall = 0;
	let nextArrival = 0;
	let size = 0;

	function bucketOf(priority: number): Bucket<W> {
		let bucket = buckets.get(priority);
		if (bucket === undefined) {
			bucket = { priority, heap: [], live: 0, passedOverSince: undefined };
			buckets.set(priority, bucket);
			let index = priorities.length;
			while (index > 0 && (priorities[index - 1] as number) > priority) index--;
			priorities.splice(index, 0, priority);
		}
		return bucket;
	}

	function dropBucket(bucket: Bucket<W>): void {
		buckets.delete(bucket.priority);
		priorities.splice(priorities.indexOf(bucket.priority), 1);
	}

	function callOf(ticket: QueueTicket | undefined): number {
		if (ticket === undefined) return nextCall++;
		let call = calls.get(ticket);
		if (call === undefined) {
			call = nextCall++;
			calls.set(ticket, call);
		}
		return call;
	}

	function see(ticket: QueueTicket | undefined): void {
		if (ticket !== undefined) callOf(ticket);
	}

	function push(item: W, priority: number, ticket: QueueTicket | undefined): QueueEntry<W> {
		const call = callOf(ticket);
		const entry: QueueEntry<W> = { item, priority, call, arrival: nextArrival++, live: true };
		const bucket = bucketOf(priority);
		bucket.heap.push(entry);
		siftUp(bucket.heap, bucket.heap.length - 1);
		bucket.live++;
		size++;
		return entry;
	}

	function choose(now: Instant): Bucket<W> | undefined {
		let top: Bucket<W> | undefined;
		let aged: Bucket<W> | undefined;
		let agedFor = -1;
		for (const priority of priorities) {
			const bucket = buckets.get(priority) as Bucket<W>;
			if (bucket.live === 0) continue;
			if (top === undefined) {
				top = bucket;
				continue;
			}
			if (agingMs === false || bucket.passedOverSince === undefined) continue;
			const waited = elapsedMs(bucket.passedOverSince, now);
			// The one passed over longest goes first, so several aged priorities take turns.
			if (waited >= agingMs && waited > agedFor) {
				aged = bucket;
				agedFor = waited;
			}
		}
		return aged ?? top;
	}

	function shift(now: Instant): W | undefined {
		const chosen = choose(now);
		if (chosen === undefined) return undefined;
		for (const priority of priorities) {
			const bucket = buckets.get(priority) as Bucket<W>;
			if (bucket !== chosen && bucket.live > 0) bucket.passedOverSince ??= now;
		}
		chosen.passedOverSince = undefined;
		for (;;) {
			const entry = popTop(chosen.heap) as QueueEntry<W>;
			if (!entry.live) continue;
			entry.live = false;
			chosen.live--;
			size--;
			if (chosen.live === 0) dropBucket(chosen);
			return entry.item;
		}
	}

	function withdraw(entry: QueueEntry<W>): boolean {
		if (!entry.live) return false;
		entry.live = false;
		size--;
		const bucket = buckets.get(entry.priority);
		if (bucket !== undefined) {
			bucket.live--;
			// Withdrawn entries leave the heap when they surface; an emptied bucket goes now.
			if (bucket.live === 0) dropBucket(bucket);
		}
		return true;
	}

	function drain(): W[] {
		const items: W[] = [];
		for (const bucket of buckets.values()) {
			for (const entry of bucket.heap) {
				if (!entry.live) continue;
				entry.live = false;
				items.push(entry.item);
			}
		}
		buckets.clear();
		priorities.length = 0;
		size = 0;
		return items;
	}

	return {
		get size() {
			return size;
		},
		see,
		push,
		shift,
		withdraw,
		drain,
	};
}

/**
 * Arms the expiry of a queued waiter: at the deadline it is taken out of `queue` and `expire`
 * runs. Re-armed while time is left, so a timer cut to the platform's longest or one that fires
 * a moment early does not end the wait early. Returns the disarm.
 */
export function armDeadline<W>(
	queue: WaitQueue<W>,
	entry: QueueEntry<W>,
	deadline: QueueDeadline,
	expire: () => void,
): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	function arm(): void {
		const left = deadline.remainingMs();
		if (left > 0) {
			timer = setTimeout(arm, Math.min(Math.ceil(left), MAX_TIMER_MS));
			return;
		}
		timer = undefined;
		if (queue.withdraw(entry)) expire();
	}
	arm();
	return () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	};
}
