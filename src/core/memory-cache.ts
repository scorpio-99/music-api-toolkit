import type { Cache, CachePeek, CacheWrapOptions } from './cache';
import { ConfigError } from './errors';

export interface MemoryCacheOptions {
	/** Entry cap; the least recently used entry goes first. Default 500. With 0 nothing is ever
	 *  stored and only the in-flight de-duplication remains. */
	maxEntries?: number;
	/** Oldest kept copy that may still answer a failed fetch. Default 7 days. Keep it at or
	 *  above the longest TTL in use. */
	maxStaleMs?: number;
}

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a copy that answered a failure is served without asking again. Long enough that
 *  re-reads during an outage do not re-run every fetcher, short enough that a read after the
 *  outage reaches the network instead of serving that copy for the key's whole TTL. */
const STALE_HOLD_MS = 5 * 60 * 1000;

interface Stored {
	value: unknown;
	storedAt: number;
}

interface Entry {
	/** Answers reads until `expiresAt`. */
	fresh?: Stored & { expiresAt: number };
	/** The stand-in for a persistent layer: what a failed fetch is answered from. */
	kept?: Stored;
}

interface Flight {
	promise: Promise<unknown>;
	/** Set by a full clear: the flight still answers its callers but stores nothing. */
	detached: boolean;
}

function isUsableTtl(ttlMs: number): boolean {
	return Number.isFinite(ttlMs) && ttlMs > 0;
}

/** The default `Cache`: one process, no persistence. Each call returns an independent cache. */
export function createMemoryCache(options?: MemoryCacheOptions): Cache {
	const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const maxStaleMs = options?.maxStaleMs ?? DEFAULT_MAX_STALE_MS;
	if (!Number.isInteger(maxEntries) || maxEntries < 0) {
		throw new ConfigError(`\`maxEntries\` must be a non-negative integer, got ${String(maxEntries)}.`);
	}
	if (Number.isNaN(maxStaleMs) || maxStaleMs < 0) {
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

	function store<T>(key: string, value: T, ttlMs: number, options: CacheWrapOptions<T> | undefined): void {
		const ttl = options?.ttlFor ? options.ttlFor(value) : ttlMs;
		if (!isUsableTtl(ttl)) return;
		const now = Date.now();
		const entry: Entry = { ...entries.get(key) };
		entry.fresh = { value, storedAt: now, expiresAt: now + ttl };
		// A value that is not worth keeping leaves the OLDER kept copy in place underneath.
		if (options?.persist !== false && options?.shouldPersist?.(value) !== false) {
			entry.kept = { value, storedAt: now };
		}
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
		function mayAnswer(copy: Stored): boolean {
			return options?.staleIfError?.(error, now - copy.storedAt) !== false;
		}

		const entry = entries.get(key);
		const kept = options?.persist === false ? undefined : entry?.kept;
		// A kept `null` is a remembered miss past its TTL: no evidence, so the error surfaces.
		if (
			entry !== undefined &&
			kept !== undefined &&
			kept.value !== null &&
			kept.value !== undefined &&
			now - kept.storedAt <= maxStaleMs &&
			mayAnswer(kept)
		) {
			const hold = Math.min(ttlMs, STALE_HOLD_MS);
			if (isUsableTtl(hold)) {
				// `storedAt` stays the kept copy's own: its age keeps growing while it is held.
				entry.fresh = { value: kept.value, storedAt: kept.storedAt, expiresAt: now + hold };
			}
			return kept;
		}
		// The fresh copy a refresh skipped was a valid answer a moment ago, and it is the only
		// one a key outside the kept layer has.
		if (skipped !== undefined && mayAnswer(skipped)) return skipped;
		return undefined;
	}

	async function load<T>(
		flight: Flight,
		key: string,
		ttlMs: number,
		fetcher: () => Promise<T>,
		skipped: Stored | undefined,
		options: CacheWrapOptions<T> | undefined,
	): Promise<T> {
		try {
			let value: T;
			try {
				value = await fetcher();
			} catch (error) {
				// After a full wipe the store holds nothing this flight may be answered from.
				if (flight.detached) throw error;
				const copy = fallback(key, ttlMs, error, skipped, options);
				if (copy === undefined) throw error;
				return copy.value as T;
			}
			if (!flight.detached) store(key, value, ttlMs, options);
			return value;
		} finally {
			// Identity check: a detached flight landing late must not remove the entry of the
			// flight that replaced it.
			if (flights.get(key) === flight) flights.delete(key);
		}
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
		if (entry !== undefined && fresh !== undefined && options?.refresh !== true) {
			put(key, entry);
			return Promise.resolve(fresh.value as T);
		}

		// Joined refresh or not: a second request would buy the same answer twice.
		const running = flights.get(key);
		if (running !== undefined) return running.promise as Promise<T>;

		// The flight is in the map BEFORE the fetcher is called and before any await: with
		// anything asynchronous in front of the registration, a same-key burst passes the
		// in-flight check as a whole and sends one request each.
		let settle!: (result: Promise<T>) => void;
		const promise = new Promise<T>((resolve) => {
			settle = resolve;
		});
		const flight: Flight = { promise, detached: false };
		flights.set(key, flight);
		settle(load(flight, key, ttlMs, fetcher, fresh, options));
		return promise;
	}

	function peek<T>(key: string): Promise<CachePeek<T> | null> {
		const now = Date.now();
		const entry = entries.get(key);
		// The newest stored value first; no TTL check, the caller applies its own to the age.
		for (const copy of [entry?.fresh, entry?.kept]) {
			if (copy !== undefined && now - copy.storedAt <= maxStaleMs) {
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
 *  caller. */
export function resolveCache(cache?: Cache | false): Cache {
	if (cache === false) return createMemoryCache({ maxEntries: 0 });
	return cache ?? createMemoryCache();
}
