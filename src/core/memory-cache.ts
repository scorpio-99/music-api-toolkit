import type { Cache, CachePeek, CacheWrapOptions } from './cache';
import { ConfigError } from './errors';

export interface MemoryCacheOptions {
	/** Entry cap; the least recently used entry goes first. Default 500. With 0 nothing is ever
	 *  stored and only the in-flight de-duplication remains. */
	maxEntries?: number;
	/** Oldest kept copy that may still answer a failed fetch, measured from the moment it was
	 *  stored — the same age `staleIfError` and `peek` report. What a key gets past its expiry
	 *  is therefore `maxStaleMs` minus its TTL, and a value at or below the longest TTL in use
	 *  leaves those keys with no stale answer at all.
	 *
	 *  Default 30 days: the longest default TTL in this library is 7 days, so every key keeps
	 *  at least three weeks in which an outage, a spent quota or a spell offline is answered
	 *  from the last good copy. Nothing here outlives the process, and a module whose data must
	 *  not be shown that long narrows the bound per key with `staleIfError`. 0 switches stale
	 *  answers off. */
	maxStaleMs?: number;
}

const OPTION_FIELDS: readonly string[] = ['maxEntries', 'maxStaleMs'];
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_STALE_MS = 30 * 24 * 60 * 60 * 1000;
/** How long a copy that answered a failure is served without asking again. Long enough that
 *  re-reads during an outage do not re-run every fetcher, short enough that a read after the
 *  outage reaches the network instead of serving that copy for the key's whole TTL. */
const STALE_HOLD_MS = 5 * 60 * 1000;

interface Stored {
	value: unknown;
	storedAt: number;
}

interface Fresh extends Stored {
	expiresAt: number;
	/** Set on a kept copy put here because it answered a failure: the error it answered. Such
	 *  an entry is not a fetched answer, and every read of it is checked as one more answer to
	 *  that failure. */
	heldFor?: { error: unknown };
}

interface Entry {
	/** Answers reads until `expiresAt`. */
	fresh?: Fresh;
	/** The stand-in for a persistent layer: what a failed fetch is answered from. */
	kept?: Stored;
}

/** What the one fetcher call of a flight came to, before any caller's failure rule. */
type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

interface Flight {
	/** Settles once the fetcher has settled and a value it resolved with is stored. */
	outcome: Promise<Outcome>;
	/** Set by a full clear: the flight still answers its callers but stores nothing. */
	detached: boolean;
}

function isUsableTtl(ttlMs: number): boolean {
	return Number.isFinite(ttlMs) && ttlMs > 0;
}

/** The caller's verdict on `copy` as an answer to `error`. A predicate that throws has not
 *  agreed, and its exception must not replace the fetch error the caller is owed. */
function permits<T>(
	options: CacheWrapOptions<T> | undefined,
	error: unknown,
	copy: Stored,
	now: number,
): boolean {
	// `null` is a remembered miss: no evidence once the source cannot be asked.
	if (copy.value === null || copy.value === undefined) return false;
	if (options?.staleIfError === undefined) return true;
	try {
		return options.staleIfError(error, now - copy.storedAt, copy.value as T) !== false;
	} catch {
		return false;
	}
}

/** The default `Cache`: one process, no persistence. Each call returns an independent cache. */
export function createMemoryCache(options?: MemoryCacheOptions): Cache {
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null || Array.isArray(options)) {
			throw new ConfigError('the memory cache options must be an object.');
		}
		// An option under a name the cache does not read would leave its default in force
		// without a word.
		for (const field of Object.keys(options)) {
			if (!OPTION_FIELDS.includes(field)) {
				throw new ConfigError(
					`unknown option \`${field}\`; the options are ${OPTION_FIELDS.join(', ')}.`,
				);
			}
		}
	}
	// `null` is not "left out": only a missing value takes the default.
	const maxEntries = options?.maxEntries === undefined ? DEFAULT_MAX_ENTRIES : options.maxEntries;
	const maxStaleMs = options?.maxStaleMs === undefined ? DEFAULT_MAX_STALE_MS : options.maxStaleMs;
	if (!Number.isInteger(maxEntries) || maxEntries < 0) {
		throw new ConfigError(`\`maxEntries\` must be a non-negative integer, got ${String(maxEntries)}.`);
	}
	// `Infinity` is allowed: no age bound for a stale answer.
	if (typeof maxStaleMs !== 'number' || Number.isNaN(maxStaleMs) || maxStaleMs < 0) {
		throw new ConfigError(`\`maxStaleMs\` must be a non-negative number, got ${String(maxStaleMs)}.`);
	}

	/** Insertion order is the LRU order: the first key is the least recently used. */
	const entries = new Map<string, Entry>();
	const flights = new Map<string, Flight>();

	/** Writes `entry` as the most recently used and evicts beyond the cap. */
	function put(key: string, entry: Entry): void {
		entries.delete(key);
		entries.set(key, entry);
		while (entries.size > maxEntries) {
			const oldest = entries.keys().next();
			if (oldest.done === true) break;
			entries.delete(oldest.value);
		}
	}

	/** Stores a fetched `value`. The caller's options decide how; one that throws must not turn
	 *  the successful fetch into a rejection: a throwing `ttlFor` stores nothing (the value is
	 *  answered, not remembered) and a throwing `shouldPersist` counts as `false`. */
	function store<T>(key: string, value: T, ttlMs: number, options: CacheWrapOptions<T> | undefined): void {
		let ttl: number;
		try {
			ttl = options?.ttlFor ? options.ttlFor(value) : ttlMs;
		} catch {
			return;
		}
		if (!isUsableTtl(ttl)) return;
		let persist = options?.persist !== false;
		if (persist && options?.shouldPersist !== undefined) {
			try {
				persist = options.shouldPersist(value) !== false;
			} catch {
				persist = false;
			}
		}
		const now = Date.now();
		const entry: Entry = { ...entries.get(key) };
		entry.fresh = { value, storedAt: now, expiresAt: now + ttl };
		// A value that is not worth keeping leaves the OLDER kept copy in place underneath.
		if (persist) entry.kept = { value, storedAt: now };
		put(key, entry);
	}

	/** The copy that answers `error`, or `undefined` when the error has to surface. */
	function fallback<T>(
		key: string,
		ttlMs: number,
		error: unknown,
		skipped: Stored | undefined,
		options: CacheWrapOptions<T> | undefined,
	): Stored | undefined {
		const now = Date.now();
		const entry = entries.get(key);
		const kept = options?.persist === false ? undefined : entry?.kept;
		if (
			entry !== undefined &&
			kept !== undefined &&
			now - kept.storedAt <= maxStaleMs &&
			permits(options, error, kept, now)
		) {
			// Held, so that re-reads during an outage do not each run the fetcher. Never over a
			// fetched value still inside its TTL (a failed refresh must not shorten its life or
			// put an older copy in front of it).
			const current = entry.fresh;
			const free = current === undefined || current.expiresAt <= now || current.heldFor !== undefined;
			const hold = Math.min(ttlMs, STALE_HOLD_MS);
			if (free && isUsableTtl(hold)) {
				// `storedAt` stays the kept copy's own: its age keeps growing while it is held.
				entry.fresh = {
					value: kept.value,
					storedAt: kept.storedAt,
					expiresAt: now + hold,
					heldFor: { error },
				};
			}
			return kept;
		}
		// The fresh copy a refresh skipped was a valid answer a moment ago, and it is the only
		// one a key outside the kept layer has.
		if (skipped !== undefined && permits(options, error, skipped, now)) return skipped;
		return undefined;
	}

	/** Whether a held copy answers THIS read: the conditions under which it answered the
	 *  failure, asked again for this caller and the copy's present age. */
	function holdAnswers<T>(held: Fresh, now: number, options: CacheWrapOptions<T> | undefined): boolean {
		return (
			options?.persist !== false &&
			now - held.storedAt <= maxStaleMs &&
			permits(options, held.heldFor?.error, held, now)
		);
	}

	/** The one fetcher call of `flight`; what it resolves with is stored under the options of
	 *  the caller that started the flight. */
	async function load<T>(
		flight: Flight,
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		options: CacheWrapOptions<T> | undefined,
	): Promise<Outcome> {
		try {
			const value = await fetcher();
			if (!flight.detached) store(key, value, ttlMs, options);
			return { ok: true, value };
		} catch (error) {
			return { ok: false, error };
		} finally {
			// Identity check: a detached flight landing late must not remove the entry of the
			// flight that replaced it.
			if (flights.get(key) === flight) flights.delete(key);
		}
	}

	/** One caller's answer from `flight`. Every caller, the one that started the flight and
	 *  every one that joined it, shares the fetched value; a failure is put to EACH caller's
	 *  own failure rule (its `staleIfError`, `persist` and the copy its refresh skipped), so a
	 *  joined `refresh` is not answered by a rule that only a plain read allowed, and a plain
	 *  read joined to a refresh is not refused a copy its own rule allows. */
	async function answer<T>(
		flight: Flight,
		key: string,
		ttlMs: number,
		skipped: Stored | undefined,
		options: CacheWrapOptions<T> | undefined,
	): Promise<T> {
		const outcome = await flight.outcome;
		if (outcome.ok) return outcome.value as T;
		// After a full wipe the store holds nothing this flight may be answered from.
		if (flight.detached) throw outcome.error;
		const copy = fallback(key, ttlMs, outcome.error, skipped, options);
		if (copy === undefined) throw outcome.error;
		return copy.value as T;
	}

	function wrap<T>(
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		options?: CacheWrapOptions<T>,
	): Promise<T> {
		const now = Date.now();
		const entry = entries.get(key);
		const fresh = entry?.fresh !== undefined && entry.fresh.expiresAt > now ? entry.fresh : undefined;
		if (
			entry !== undefined &&
			fresh !== undefined &&
			options?.refresh !== true &&
			(fresh.heldFor === undefined || holdAnswers(fresh, now, options))
		) {
			put(key, entry);
			return Promise.resolve(fresh.value as T);
		}
		// A held copy is the kept one under another name: only a FETCHED value counts as the
		// answer a refresh skipped.
		const skipped = fresh?.heldFor === undefined ? fresh : undefined;

		// Joined refresh or not: a second request would buy the same answer twice.
		const running = flights.get(key);
		if (running !== undefined) return answer(running, key, ttlMs, skipped, options);

		// The flight is in the map BEFORE the fetcher is called and before any await: with
		// anything asynchronous in front of the registration, a same-key burst passes the
		// in-flight check as a whole and sends one request each.
		let settle!: (outcome: Promise<Outcome>) => void;
		const outcome = new Promise<Outcome>((resolve) => {
			settle = resolve;
		});
		const flight: Flight = { outcome, detached: false };
		flights.set(key, flight);
		settle(load(flight, key, ttlMs, fetcher, options));
		return answer(flight, key, ttlMs, skipped, options);
	}

	function peek<T>(key: string): Promise<CachePeek<T> | null> {
		const now = Date.now();
		const entry = entries.get(key);
		// The newest stored value first; no TTL check, the caller applies its own to the age.
		// `maxStaleMs` bounds what is past its TTL only: a value `wrap` still serves as fresh is
		// never hidden here.
		const fresh = entry?.fresh;
		for (const copy of [fresh, entry?.kept]) {
			if (copy === undefined) continue;
			const live = copy === fresh && fresh.expiresAt > now && fresh.heldFor === undefined;
			if (live || now - copy.storedAt <= maxStaleMs) {
				return Promise.resolve({ value: copy.value as T, ageMs: now - copy.storedAt });
			}
		}
		return Promise.resolve(null);
	}

	function clear(prefixes?: readonly string[]): void {
		if (prefixes === undefined) {
			entries.clear();
			for (const flight of flights.values()) flight.detached = true;
			flights.clear();
			return;
		}
		for (const key of [...entries.keys()]) {
			if (prefixes.some((prefix) => key.startsWith(prefix))) entries.delete(key);
		}
	}

	return { wrap, peek, clear };
}

/** The cache a client works with, from its `cache` option: the given one, a memory cache of
 *  its own when none is given, and for `false` a cache that stores nothing. In-flight
 *  de-duplication stays in every case: it is what keeps a fan-out from sending one request per
 *  caller. Anything else (`true`, `null`, an object without `wrap`, `peek` and `clear`) is a
 *  `ConfigError`, carrying `provider` when given. */
export function resolveCache(cache?: Cache | false, provider?: string): Cache {
	if (cache === false) return createMemoryCache({ maxEntries: 0 });
	if (cache === undefined) return createMemoryCache();
	// Checked here, not at the first read: a wrong value would otherwise surface as a bare
	// `TypeError` from inside a read, which callers take for an invalid call argument.
	const methods = cache as Partial<Record<keyof Cache, unknown>> | null;
	if (
		typeof methods !== 'object' ||
		methods === null ||
		typeof methods.wrap !== 'function' ||
		typeof methods.peek !== 'function' ||
		typeof methods.clear !== 'function'
	) {
		const got = cache === null ? 'null' : Array.isArray(cache) ? 'an array' : typeof cache;
		throw new ConfigError(
			`${provider === undefined ? '' : `${provider}: `}\`cache\` must be a cache (an object with \`wrap\`, \`peek\` and \`clear\`) or false, got ${got}.`,
			{ provider },
		);
	}
	return cache;
}
