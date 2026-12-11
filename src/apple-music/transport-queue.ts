import {
	checkedQueueTicket,
	createQueueDeadline,
	createQueueTicket,
	priorityRank,
	queueBound,
	type QueueDeadline,
	type QueueTicket,
	type Semaphore,
} from '../core/internal';
import { APPLE_MUSIC_PROVIDER } from './errors';
import type { AppleMusicReadOptions } from './options';
import { rangeFailure } from './validate';

// The queue: where a call's requests wait for a request slot, and how the readers of one key
// that share a fetch move that fetch up the queue.

/** Where the requests of one call queue: its rank, the call they belong to, and how long each
 *  of them may wait for its turn. */
export interface CallPlace {
	rank: number;
	/** Without one, each request of the call is placed by its arrival (a call of one request,
	 *  and its repeats). */
	ticket: QueueTicket | undefined;
	maxQueueMs: number | false;
}

/** What one attempt carries to the queue besides its rank. */
export interface AttemptPlace {
	ticket: QueueTicket | undefined;
	deadline: QueueDeadline | undefined;
}

/**
 * `options` with a queue ticket: the caller's own, or a new one for this call. A call that
 * sends several requests (a page walk, the chunks of an id list) passes the result to each of
 * them, so that they keep the call's place in the queue instead of going to the back behind
 * every call that started after it. A `ticket` that is not one from `createQueueTicket` is a
 * `TypeError`.
 */
export function withCallTicket<O extends AppleMusicReadOptions>(options: O | undefined): O {
	if (checkedQueueTicket(options?.ticket, APPLE_MUSIC_PROVIDER) !== undefined) return options as O;
	return { ...options, ticket: createQueueTicket() } as O;
}

/** The rank, ticket and queue bound of a call; a wrong one is a `TypeError` or `RangeError`,
 *  thrown before anything is queued. `clientMaxQueueMs` is the client's bound. */
export function placeOf(
	options: AppleMusicReadOptions | undefined,
	clientMaxQueueMs: number | false,
): CallPlace {
	const rank = priorityRank(options?.priority, APPLE_MUSIC_PROVIDER);
	const given = checkedQueueTicket(options?.ticket, APPLE_MUSIC_PROVIDER);
	const maxQueueMs = queueBound(
		rangeFailure,
		'maxQueueMs',
		options?.maxQueueMs === undefined ? clientMaxQueueMs : options.maxQueueMs,
	);
	return { rank, ticket: given, maxQueueMs };
}

/** The queue place of one attempt: the call's ticket, and a deadline that starts now. */
export function attemptPlace(call: CallPlace): AttemptPlace {
	return {
		ticket: call.ticket,
		deadline:
			call.maxQueueMs === false
				? undefined
				: createQueueDeadline(call.maxQueueMs, { provider: APPLE_MUSIC_PROVIDER }),
	};
}

/** The readers of one cache key that are under way together. The cache lets them share one
 *  fetch; this is what lets that fetch wait in the queue as its most urgent reader. */
export interface Flight {
	/** The best (lowest) rank among the readers so far. */
	rank: number;
	readers: number;
	/** One per attempt that is waiting for a slot: called with a better rank, it queues the
	 *  attempt again at that rank. */
	waiting: Set<(rank: number) => void>;
}

export interface Flights {
	has(key: string): boolean;
	/** A reader of a key in flight JOINS that flight, whatever its priority: one key is one
	 *  request. What a more urgent reader brings along is its place in the queue. */
	join(key: string, rank: number): Flight;
	leave(key: string, flight: Flight): void;
}

/** The cached reads under way in one transport, by key. */
export function createFlights(): Flights {
	const flights = new Map<string, Flight>();
	return {
		has: (key) => flights.has(key),
		join(key, rank) {
			let flight = flights.get(key);
			if (flight === undefined) {
				flight = { rank, readers: 0, waiting: new Set() };
				flights.set(key, flight);
			} else if (rank < flight.rank) {
				flight.rank = rank;
				for (const enter of [...flight.waiting]) enter(rank);
			}
			flight.readers++;
			return flight;
		},
		leave(key, flight) {
			flight.readers--;
			if (flight.readers === 0 && flights.get(key) === flight) flights.delete(key);
		},
	};
}

/** What an attempt's second queue entry answers with when the first one already ran it. */
const SLOT_NOT_NEEDED = Symbol('apple-music: slot not needed');

/** One attempt in a request slot. An attempt of a shared flight can be queued again at a
 *  better rank while it waits (the semaphore cannot move a waiter): whichever entry gets a
 *  slot first runs it, the other gives its slot straight back. An entry its queue refuses
 *  (a spent deadline) ends the attempt, and the other entry then runs nothing either. */
export function inSlot<T>(
	semaphore: Semaphore,
	task: () => Promise<T>,
	rank: number,
	place: AttemptPlace,
	flight: Flight | undefined,
): Promise<T> {
	if (flight === undefined) return semaphore.run(task, { priority: rank, ...place });
	const { waiting } = flight;
	return new Promise<T>((resolve, reject) => {
		let started = false;
		function enter(at: number): void {
			let ran = false;
			semaphore
				.run(
					(): Promise<T | typeof SLOT_NOT_NEEDED> => {
						if (started) return Promise.resolve(SLOT_NOT_NEEDED);
						started = true;
						ran = true;
						waiting.delete(enter);
						return task();
					},
					{ priority: at, ...place },
				)
				.then(
					(value) => {
						if (value !== SLOT_NOT_NEEDED) resolve(value);
					},
					(error: unknown) => {
						if (ran) {
							reject(error);
						} else if (!started) {
							started = true;
							waiting.delete(enter);
							reject(error);
						}
					},
				);
		}
		waiting.add(enter);
		// The flight's rank at this moment: a reader may have joined since the first attempt.
		enter(flight.rank);
	});
}
