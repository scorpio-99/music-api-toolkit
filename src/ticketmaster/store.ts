import { deepFreeze, staleCopyMayAnswer, staleOnErrorCovers, wrapWithStaleOnError } from '../core/internal';
import type { Cache, StaleAnswerEvent, StaleOnError } from '../core/internal';
import { TICKETMASTER_PROVIDER } from './errors';
import { createLru } from './lru';
import { TICKETMASTER_KEY_PREFIX } from './params';

export interface StoreReadOptions<T> {
	/** What the key holds: `StaleAnswerEvent.kind` of a stale answer. */
	kind: string;
	/** Go to the network; see `TicketmasterReadOptions.refresh`. */
	refresh?: boolean | undefined;
	/** As core's `CacheWrapOptions.ttlFor`: a miss deserves a shorter life. */
	ttlFor?: ((value: T) => number) | undefined;
	/** As core's `StaleOnErrorWrapOptions.isMiss`: a stored empty candidate list must not turn
	 *  a failure into "gone" or "no events". */
	isMiss?: ((value: T) => boolean) | undefined;
	/** As core's `StaleOnErrorWrapOptions.refuses`. */
	refuses?: ((error: unknown, ageMs: number) => boolean) | undefined;
}

export interface StoreResult<T> {
	value: T;
	/** The value was fetched by the request this call made or joined, not read from a stored
	 *  copy. */
	fromNetwork: boolean;
}

export interface TicketmasterStore {
	/** Through the injected cache, with the stale-if-error policy. */
	cached<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		options: StoreReadOptions<T>,
	): Promise<StoreResult<T>>;
	/** Through the instance's bounded memo only: never the injected cache, never stale. */
	memoized<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		refresh?: boolean,
	): Promise<StoreResult<T>>;
	/** Whether a copy of age `ageMs` may answer the failure `error` of a read made with or
	 *  without `refresh`: the rule of `cached` (core's `staleCopyMayAnswer`), for the
	 *  instance's other stores of Event Content. */
	mayAnswerFailure(error: unknown, ageMs: number, refresh: boolean): boolean;
	/** Tells the client's `onStale` that a stored copy answered a failure. `cached` does it
	 *  itself; this is for the instance's other stores of Event Content. */
	reportStale(event: StaleAnswerEvent): void;
	/** Drops everything stored: the memo, and every entry of this module in the cache (all of a
	 *  cache of the client's own; the `ticketmaster:` keys of an injected one). */
	reset(): void;
}

export interface TicketmasterStoreOptions {
	/** `ttl.maxStaleMs`: how old a copy may be to answer a failed request. */
	maxStaleMs: number;
	/** Which failed reads a stored copy may answer at all. */
	staleOnError: StaleOnError;
	/** The clock of the memo, epoch ms. */
	now: () => number;
	/** `false`: the memo keeps nothing (`cache: false`); requests in flight are still shared. */
	keep: boolean;
	/** The cache is the client's own, not one the caller injected. */
	ownsCache: boolean;
	/** Must not throw. */
	onStale?: ((event: StaleAnswerEvent) => void) | undefined;
}

/** Keyword searches kept per instance. */
const SEARCH_MEMO_ENTRIES = 100;

interface Outcome<T> extends StoreResult<T> {
	/** The request of this flight failed and a stored copy answered in its place. */
	answeredFailure?: { error: unknown };
}

interface Flight {
	promise: Promise<Outcome<unknown>>;
	refresh: boolean;
	/** What the request of this flight brought. */
	arrived?: { value: unknown };
}

export function createTicketmasterStore(cache: Cache, options: TicketmasterStoreOptions): TicketmasterStore {
	const { maxStaleMs, staleOnError, now, onStale } = options;
	/** An entry expires at a fixed instant set when its value was FETCHED; a read never moves
	 *  it, and an expired entry is dropped (it never answers again, so it must not hold a place
	 *  a live entry needs). */
	const memo = createLru<{ value: unknown; expiresAt: number }>(options.keep ? SEARCH_MEMO_ENTRIES : 0, {
		isDead: ({ expiresAt }) => expiresAt <= now(),
		now,
	});
	/** One flight per key for BOTH layers, registered before any await: joined callers get the
	 *  outcome of the same request, whatever the injected cache does about de-duplication. The
	 *  exception is a plain read beside a refresh: the cache answers it or joins it to the
	 *  refresh (rule 2 of the `Cache` contract), and one that does not join sends again. */
	const flights = new Map<string, Flight>();

	function start<T>(key: string, refresh: boolean, load: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
		const promise = load().finally(() => {
			if (flights.get(key)?.promise === promise) flights.delete(key);
		});
		flights.set(key, { promise, refresh });
		return promise;
	}

	// A copy may answer a failure only inside the bound (the terms: no Event Content cached
	// "other than for reasonable periods in order to provide the service you are providing")
	// and never after an auth failure. A spent day quota IS a failure
	// a stored copy answers: that is the main purpose.
	function mayAnswerFailure(error: unknown, ageMs: number, refresh: boolean): boolean {
		return staleCopyMayAnswer(error, ageMs, { staleOnError, refresh, maxStaleMs, credentialed: true });
	}

	function reportStale(event: StaleAnswerEvent): void {
		onStale?.(event);
	}

	async function load<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		refresh: boolean,
		read: StoreReadOptions<T>,
	): Promise<Outcome<T>> {
		let fetched = false;
		let failure: { error: unknown } | undefined;
		const value = await wrapWithStaleOnError<T>(
			cache,
			key,
			ttlMs,
			async () => {
				try {
					// Frozen before the cache keeps it (core's `deepFreeze` rule): every later
					// reader shares the object, so none may change it.
					const result = deepFreeze(await fetcher());
					fetched = true;
					const flight = flights.get(key);
					if (flight !== undefined) flight.arrived = { value: result };
					return result;
				} catch (error) {
					failure = { error };
					throw error;
				}
			},
			{
				staleOnError,
				maxStaleMs,
				credentialed: true,
				isMiss: read.isMiss,
				refuses: read.refuses,
				refresh,
				ttlFor: read.ttlFor,
				quotaBound: true,
				provider: TICKETMASTER_PROVIDER,
				kind: read.kind,
				onStale: reportStale,
			},
		);
		// And frozen as read back: an injected cache may hand out a copy of its own.
		const outcome: Outcome<T> = { value: deepFreeze(value), fromNetwork: fetched };
		if (failure !== undefined) outcome.answeredFailure = failure;
		return outcome;
	}

	async function cached<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		read: StoreReadOptions<T>,
	): Promise<StoreResult<T>> {
		const refresh = read.refresh === true;
		const running = flights.get(key);
		if (running === undefined) {
			const { value, fromNetwork } = await start(key, refresh, () =>
				load(key, ttlMs, fetcher, refresh, read),
			);
			return { value, fromNetwork };
		}
		// A plain read beside a refresh asks the cache under its own rule: a copy that may answer
		// it does, and without one the cache joins it to the refresh's request.
		if (!refresh && running.refresh) {
			const { value, fromNetwork } = await load(key, ttlMs, fetcher, false, read);
			return { value, fromNetwork: fromNetwork || running.arrived?.value === value };
		}
		const joined = (await running.promise) as Outcome<T>;
		if (!refresh || running.refresh || joined.fromNetwork) {
			return { value: joined.value, fromNetwork: joined.fromNetwork };
		}
		// A refresh that joined a plain read shares its REQUEST. The copy that stood in for a
		// failed request is what a refresh must not get unless the mode covers a refresh (the
		// flight has reported it), and a copy read without a request is not the network.
		if (joined.answeredFailure !== undefined) {
			if (staleOnErrorCovers(staleOnError, true)) return { value: joined.value, fromNetwork: false };
			throw joined.answeredFailure.error;
		}
		return cached(key, ttlMs, fetcher, read);
	}

	function memoized<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		refresh?: boolean,
	): Promise<StoreResult<T>> {
		if (refresh !== true) {
			const entry = memo.get(key);
			if (entry !== undefined) {
				return Promise.resolve({ value: entry.value as T, fromNetwork: false });
			}
		}
		const running = flights.get(key);
		if (running !== undefined) return running.promise as Promise<StoreResult<T>>;
		return start(key, true, async () => {
			const value = deepFreeze(await fetcher());
			if (ttlMs > 0) memo.set(key, { value, expiresAt: now() + ttlMs });
			return { value, fromNetwork: true };
		});
	}

	function reset(): void {
		memo.clear();
		// A request still in flight must not be joined by a read made after the reset.
		flights.clear();
		// An injected cache may hold other modules' entries: only this module's keys go.
		cache.clear(options.ownsCache ? undefined : [TICKETMASTER_KEY_PREFIX]);
	}

	return { cached, memoized, mayAnswerFailure, reportStale, reset };
}
