export interface CacheWrapOptions<T> {
	/** The caller wants the network: a fresh entry is skipped and the fetcher runs. Stored
	 *  copies are NOT cleared first — a failed fetch is still answered by one. A request
	 *  already in flight for the key is joined. */
	refresh?: boolean;
	/** `false`: keep this key out of durable storage and give it no stale fallback. For
	 *  high-cardinality keys (typed search terms, ad-hoc id sets) that would only churn a
	 *  persistent store. Default `true`. */
	persist?: boolean;
	/** Return `false` for a value that is a valid answer but not a state worth keeping (an
	 *  empty assembled list): it is held for its TTL in the running process, but it does not
	 *  replace the kept copy a later failure or a later process start would be answered from. */
	shouldPersist?: (value: T) => boolean;
	/** The TTL for this value, in place of `ttlMs`: a miss or an empty result usually deserves
	 *  a shorter life than a hit. Called once per successful fetch. */
	ttlFor?: (value: T) => number;
	/** Decides whether a stored copy may answer a failed fetch; `ageMs` is the time since that
	 *  copy was stored. Return `false` to let the error surface: for an error no old copy
	 *  should paper over (a rejected credential), or for a copy older than the data may
	 *  lawfully or sensibly be shown. Default: every error, any age the cache still holds. */
	staleIfError?: (error: unknown, ageMs: number) => boolean;
	/** The fetch spends a scarce shared budget (a daily quota). An implementation that
	 *  revalidates stored copies in the background must pace that for this key instead of
	 *  doing it on every cold read. */
	quotaBound?: boolean;
}

export interface CachePeek<T> {
	value: T;
	/** Time since the value was stored. The caller compares it with its own TTL. */
	ageMs: number;
}

/**
 * The caching POLICY the provider modules rely on. Any implementation must guarantee:
 *
 * 1. Within the TTL of a successful fetch (`ttlMs`, or `ttlFor(value)` when given), `wrap`
 *    answers from the store without calling `fetcher`.
 * 2. Concurrent `wrap` calls for one key share ONE `fetcher` call. The in-flight entry is
 *    registered synchronously, before any await. The first caller's fetcher and options are
 *    the ones that count for that flight.
 * 3. A fetcher that throws stores nothing. A resolved `null` IS stored (a remembered miss).
 * 4. When the fetcher throws and a kept copy exists (see `persist`, `staleIfError`), `wrap`
 *    resolves with that copy instead of rejecting — even one older than its TTL. A kept `null`
 *    never answers a failure. With no usable copy, it rejects with the fetcher's error,
 *    unchanged.
 * 5. `refresh` as documented on the option.
 *
 * It MAY additionally serve a stored copy younger than its TTL at once and revalidate it in
 * the background (see `quotaBound`); callers must not depend on that either way.
 *
 * Keys are opaque strings, passed through verbatim. Values are JSON-serialisable and must be
 * treated as read-only by callers: an implementation may hand every caller the same object.
 */
export interface Cache {
	wrap<T>(key: string, ttlMs: number, fetcher: () => Promise<T>, options?: CacheWrapOptions<T>): Promise<T>;
	/** The stored copy for `key`, whatever its age, without fetching and without counting as
	 *  a use. `null` when nothing is stored. */
	peek<T>(key: string): Promise<CachePeek<T> | null>;
	/** Drops every stored entry whose key starts with one of `prefixes`; requests in flight
	 *  stay joinable and still store their result. Without an argument: drops everything and
	 *  detaches the requests in flight (each still answers its callers, but is no longer
	 *  joined and stores nothing). */
	clear(prefixes?: readonly string[]): void;
}
