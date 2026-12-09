import { HttpError } from '../core/index';
import type { Cache } from '../core/index';
import { createLru } from './lru';

export interface StoreReadOptions<T> {
	/** Network first; the stored copy stays until the request succeeds. */
	refresh?: boolean;
	/** The TTL for this value in place of the default: a miss deserves a shorter life. */
	ttlFor?: (value: T) => number;
	/** Values that say "nothing there" (`null`, an empty candidate list). A stored one never
	 *  answers a FAILED request: the failure would turn into "gone" or "no events". */
	isMiss?: (value: T) => boolean;
}

export interface StoreResult<T> {
	value: T;
	/** The value was fetched by this very call, not read from a stored copy. */
	fromNetwork: boolean;
}

export interface TicketmasterStore {
	/** Through the injected cache, with the stale-if-error policy. */
	cached<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		options?: StoreReadOptions<T>,
	): Promise<StoreResult<T>>;
	/** Through the instance's bounded memo only: never the injected cache, never stale. */
	memoized<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		refresh?: boolean,
	): Promise<StoreResult<T>>;
	/** Drops the memo. The injected cache is the caller's to clear. */
	reset(): void;
}

/** Keyword searches kept per instance. */
const SEARCH_MEMO_ENTRIES = 100;

/** A missing, invalid or revoked key. Stored content must not answer past that point. */
function isAuthFailure(error: unknown): boolean {
	return error instanceof HttpError && (error.status === 401 || error.status === 403);
}

export function createTicketmasterStore(cache: Cache, staleIfErrorMs: number): TicketmasterStore {
	const memo = createLru<{ value: unknown; expiresAt: number }>(SEARCH_MEMO_ENTRIES);
	/** One flight per key for BOTH layers, registered before any await: joined callers get the
	 *  outcome of the same checks below, whatever the injected cache does about de-duplication. */
	const flights = new Map<string, Promise<StoreResult<unknown>>>();

	function share<T>(key: string, load: () => Promise<StoreResult<T>>): Promise<StoreResult<T>> {
		const running = flights.get(key);
		if (running !== undefined) return running as Promise<StoreResult<T>>;
		const flight = load().finally(() => {
			if (flights.get(key) === flight) flights.delete(key);
		});
		flights.set(key, flight);
		return flight;
	}

	// A copy may answer a failure only inside the bound (Event Content may be kept for
	// reasonable periods only) and never after an auth failure. A spent day quota IS a failure
	// a stored copy answers: that is the main purpose.
	function staleIfError(error: unknown, ageMs: number): boolean {
		return staleIfErrorMs > 0 && ageMs <= staleIfErrorMs && !isAuthFailure(error);
	}

	function cached<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		options?: StoreReadOptions<T>,
	): Promise<StoreResult<T>> {
		return share(key, async () => {
			let fetched = false;
			let failure: { error: unknown } | undefined;
			const value = await cache.wrap<T>(
				key,
				ttlMs,
				async () => {
					try {
						const result = await fetcher();
						fetched = true;
						return result;
					} catch (error) {
						failure = { error };
						throw error;
					}
				},
				{ refresh: options?.refresh, ttlFor: options?.ttlFor, staleIfError, quotaBound: true },
			);
			// The cache answered a failure with a stored copy. A stored miss is no evidence.
			if (failure !== undefined && options?.isMiss?.(value) === true) throw failure.error;
			return { value, fromNetwork: fetched };
		});
	}

	function memoized<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		refresh?: boolean,
	): Promise<StoreResult<T>> {
		if (refresh !== true) {
			const entry = memo.get(key);
			if (entry !== undefined && entry.expiresAt > Date.now()) {
				return Promise.resolve({ value: entry.value as T, fromNetwork: false });
			}
		}
		return share(key, async () => {
			const value = await fetcher();
			if (ttlMs > 0) memo.set(key, { value, expiresAt: Date.now() + ttlMs });
			return { value, fromNetwork: true };
		});
	}

	return { cached, memoized, reset: () => memo.clear() };
}
