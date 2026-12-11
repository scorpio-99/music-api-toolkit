import { HttpError, deepFreeze, neverStale, staleOnErrorCovers } from '../core/internal';
import type { Cache, StaleOnError } from '../core/internal';
import { createLru } from './lru';
import type { TicketmasterStaleEvent, TicketmasterStaleKind } from './model';
import { TICKETMASTER_KEY_PREFIX } from './params';

export interface StoreReadOptions<T> {
	/** What the key holds: the name a stale answer is reported under. */
	kind: TicketmasterStaleKind;
	/** Go to the network; the stored copy stays until the request succeeds. A failure surfaces
	 *  (no stored copy answers it) unless the client's `staleOnError` covers a refresh. */
	refresh?: boolean;
	/** The TTL for this value in place of the default: a miss deserves a shorter life. */
	ttlFor?: (value: T) => number;
	/** Values that say "nothing there" (an empty candidate list). A stored one never answers a
	 *  FAILED request: the failure would turn into "gone" or "no events". `null` needs no
	 *  naming, the cache refuses it itself. */
	isMiss?: (value: T) => boolean;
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
	 *  without `refresh`: the mode, the bound and the auth rule of `cached`, for the instance's
	 *  other stores of Event Content. */
	mayAnswerFailure(error: unknown, ageMs: number, refresh: boolean): boolean;
	/** Tells the client's `onStale` that a stored copy answered the failure `error`. `cached`
	 *  does it itself; this is for the instance's other stores of Event Content. */
	reportStale(event: TicketmasterStaleEvent): void;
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
	onStale?: (event: TicketmasterStaleEvent) => void;
}

/** Keyword searches kept per instance. */
const SEARCH_MEMO_ENTRIES = 100;

/** An invalid call argument (an unknown priority). It says nothing about the API, so no stored
 *  copy answers it: the mistake would never be seen. Failures of `fetch` itself arrive as
 *  `NetworkError`, never as a bare `TypeError`. */
function isCallerMistake(error: unknown): boolean {
	return error instanceof TypeError || error instanceof RangeError;
}

/** A missing, invalid or revoked key. Stored content must not answer past that point. */
function isAuthFailure(error: unknown): boolean {
	return error instanceof HttpError && (error.status === 401 || error.status === 403);
}

interface Outcome<T> extends StoreResult<T> {
	/** The request of this flight failed and a stored copy answered in its place. */
	answeredFailure?: { error: unknown };
}

interface Flight {
	promise: Promise<Outcome<unknown>>;
	refresh: boolean;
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
	 *  outcome of the same request, whatever the injected cache does about de-duplication. */
	const flights = new Map<string, Flight>();

	function start<T>(key: string, refresh: boolean, load: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
		const promise = load().finally(() => {
			if (flights.get(key)?.promise === promise) flights.delete(key);
		});
		flights.set(key, { promise, refresh });
		return promise;
	}

	// A copy may answer a failure only inside the bound (Event Content may be kept for
	// reasonable periods only) and never after an auth failure. A spent day quota IS a failure
	// a stored copy answers: that is the main purpose.
	function mayAnswerFailure(error: unknown, ageMs: number, refresh: boolean): boolean {
		return (
			staleOnErrorCovers(staleOnError, refresh) &&
			maxStaleMs > 0 &&
			ageMs <= maxStaleMs &&
			!isAuthFailure(error) &&
			!isCallerMistake(error)
		);
	}

	function reportStale(event: TicketmasterStaleEvent): void {
		onStale?.(event);
	}

	async function load<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		refresh: boolean,
		options: StoreReadOptions<T>,
	): Promise<Outcome<T>> {
		let fetched = false;
		let failure: { error: unknown } | undefined;
		/** The last failure the cache was allowed to answer from a stored copy on this read. */
		let permitted: { error: unknown; ageMs: number } | undefined;
		const value = await cache.wrap<T>(
			key,
			ttlMs,
			async () => {
				try {
					// Frozen before the cache keeps it (core's `deepFreeze` rule): every later
					// reader shares the object, so none may change it.
					const result = deepFreeze(await fetcher());
					fetched = true;
					return result;
				} catch (error) {
					failure = { error };
					throw error;
				}
			},
			{
				refresh,
				ttlFor: options.ttlFor,
				// The cache asks this on every read a stored copy would answer because of a
				// failure, so the bound and the miss rule hold on each of them.
				staleIfError: staleOnErrorCovers(staleOnError, refresh)
					? (error, ageMs, copy) => {
							if (!mayAnswerFailure(error, ageMs, refresh) || options.isMiss?.(copy) === true)
								return false;
							permitted = { error, ageMs };
							return true;
						}
					: neverStale,
				quotaBound: true,
			},
		);
		// And frozen as read back: an injected cache may hand out a copy of its own.
		const outcome: Outcome<T> = { value: deepFreeze(value), fromNetwork: fetched };
		if (failure !== undefined) outcome.answeredFailure = failure;
		// A read the cache resolved without a fetched value after asking whether a copy may
		// answer a failure IS such an answer: the request that just failed, or one the cache
		// still holds the failure of.
		if (!fetched && permitted !== undefined) reportStale({ kind: options.kind, ...permitted });
		return outcome;
	}

	async function cached<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		options: StoreReadOptions<T>,
	): Promise<StoreResult<T>> {
		const refresh = options.refresh === true;
		const running = flights.get(key);
		if (running === undefined) {
			const { value, fromNetwork } = await start(key, refresh, () =>
				load(key, ttlMs, fetcher, refresh, options),
			);
			return { value, fromNetwork };
		}
		// A plain read shares whatever is in flight, a refresh's failure included.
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
		return cached(key, ttlMs, fetcher, options);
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
