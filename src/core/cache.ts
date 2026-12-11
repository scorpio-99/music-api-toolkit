export interface CacheWrapOptions<T> {
	/** The caller wants the network: a fresh entry is skipped and the fetcher runs. Stored
	 *  copies are NOT cleared first — a failed fetch may still be answered by one (failure rule
	 *  below). A request already in flight for the key is joined. Default `false`. */
	refresh?: boolean | undefined;
	/** `false`: keep this key out of durable storage and give it no stale fallback. For
	 *  high-cardinality keys (typed search terms, ad-hoc id sets) that would only churn a
	 *  persistent store. Default `true`. Use one setting per key: the kept layer belongs to the
	 *  key, not to the call. */
	persist?: boolean | undefined;
	/** Return `false` for a value that is a valid answer but not a state worth keeping (an
	 *  empty assembled list): it is held for its TTL in the running process, but it does not
	 *  replace the kept copy a later failure or a later process start would be answered from. */
	shouldPersist?: ((value: T) => boolean) | undefined;
	/** The TTL for this value, in place of `ttlMs`: a miss or an empty result usually deserves
	 *  a shorter life than a hit. Called once per successful fetch. A result that is not a
	 *  positive finite number returns the value WITHOUT storing it — the way to hand a caller
	 *  an answer that must not be remembered (a partial result). What was stored before stays. */
	ttlFor?: ((value: T) => number) | undefined;
	/** Decides whether a stored copy may answer a failed fetch. `ageMs` is the time since that
	 *  copy was stored, `value` is the copy. Return `false` to let the error surface:
	 *  - for an error no old copy should paper over (a rejected credential),
	 *  - for a copy older than the data may lawfully or sensibly be shown,
	 *  - for a value that means "nothing there" (an empty list, a zero series): a remembered
	 *    miss is no evidence once the source cannot be asked. `null` and `undefined` are
	 *    refused by the cache itself; every other shape of miss is the module's to name here.
	 *
	 *  Asked again on EVERY read the copy would answer because of a failure, not only on the
	 *  read that failed (failure rule below). A predicate that throws counts as `false`.
	 *  Default: every error, any age the cache still holds, any non-null value. */
	staleIfError?: ((error: unknown, ageMs: number, value: T) => boolean) | undefined;
	/** The fetch spends a scarce shared budget (a daily quota). An implementation that
	 *  revalidates stored copies in the background must pace that for this key instead of
	 *  doing it on every cold read. Default `false`. */
	quotaBound?: boolean | undefined;
}

/** A `staleIfError` for keys whose stored copy must never answer a failure. */
export function neverStale(): boolean {
	return false;
}

export interface CachePeek<T> {
	readonly value: T;
	/** Time since the value was stored, in ms. The caller compares it with its own TTL. */
	readonly ageMs: number;
}

/**
 * The caching POLICY the provider modules rely on. Any implementation must guarantee:
 *
 * 1. Within the TTL of a successful fetch (`ttlMs`, or `ttlFor(value)` when given), `wrap`
 *    answers from the store without calling `fetcher`.
 * 2. Concurrent `wrap` calls for one key share ONE `fetcher` call. The in-flight entry is
 *    registered synchronously, before any await. The first caller's fetcher is the one that
 *    runs, and its storing options (`ttlFor`, `persist`, `shouldPersist`) decide how the
 *    value is stored; every caller gets that value. When the fetcher throws, the failure
 *    rule (4) is applied to EACH caller with that caller's own options: a joined `refresh`
 *    is not answered from a copy because the read it joined would have been, and a plain
 *    read joined to a `refresh` may be answered from a copy the `refresh` was refused. A
 *    fetcher must not `wrap` its own key: it would join itself and never settle.
 * 3. A fetcher that throws stores nothing. A resolved `null` IS stored (a remembered miss).
 * 4. The failure rule. When the fetcher throws, `wrap` resolves with a stored copy instead of
 *    rejecting if and only if ALL of these hold:
 *    - the copy is the kept one (see `persist`, `shouldPersist`), which may be older than its
 *      TTL, or, when no kept copy may answer, the fresh copy a `refresh` skipped. The kept
 *      copy comes first even when the skipped one is newer: a value `shouldPersist` declined
 *      was judged no state to fall back on, so a failed `refresh` may show the older kept copy
 *      while a plain read inside the TTL still gets the newer value;
 *    - its value is neither `null` nor `undefined`;
 *    - `staleIfError(error, ageMs, value)`, when given, does not return `false`.
 *    Otherwise it rejects with the fetcher's error, unchanged. A failure is never turned into
 *    "nothing there".
 *
 *    An implementation MAY go on answering from that copy for a short while without calling
 *    the fetcher (so that re-reads during an outage do not each wait for a timeout). Every
 *    such read is still an answer to a failure: the same three conditions are checked again
 *    with the read's own options, the copy's age at that moment and the error it first
 *    answered, and the fetcher is called when they no longer hold. An age bound or a miss
 *    test in `staleIfError` therefore holds on every read, not only on the first.
 * 5. `refresh` as documented on the option.
 *
 * It MAY additionally serve a stored copy younger than its TTL at once and revalidate it in
 * the background (see `quotaBound`); callers must not depend on that either way.
 *
 * Keys are opaque strings, passed through verbatim; they may carry user input (a typed search
 * term), which is why such keys are passed with `persist: false`: an implementation that
 * writes those to durable storage anyway keeps that input there. Values are JSON-serialisable
 * and read-only: an implementation may hand every caller the same object, and the modules of
 * this package deep-freeze every value they store and every value they read back
 * (`deepFreeze`, which states the rule).
 */
export interface Cache {
	/** The value stored under `key` while it is younger than `ttlMs` (or than `ttlFor(value)`),
	 *  else what `fetcher` resolves with, stored for that long; concurrent calls for one key
	 *  share one `fetcher` call. A failed fetch rejects unless the failure rule (4) lets a stored
	 *  copy answer. `options` as documented on `CacheWrapOptions`. */
	wrap<T>(key: string, ttlMs: number, fetcher: () => Promise<T>, options?: CacheWrapOptions<T>): Promise<T>;
	/** The stored copy for `key`, whatever its age, without fetching and without counting as
	 *  a use. `null` when nothing is stored. */
	peek<T = unknown>(key: string): Promise<CachePeek<T> | null>;
	/** Drops every stored entry whose key starts with one of `prefixes`; requests in flight
	 *  stay joinable and still store their result. Without an argument: drops everything and
	 *  detaches the requests in flight (each still answers its callers, but is no longer
	 *  joined and stores nothing). */
	clear(prefixes?: readonly string[]): void;
}
