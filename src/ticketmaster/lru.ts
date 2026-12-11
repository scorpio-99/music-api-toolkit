export interface Lru<T> {
	/** The live value under `key`, made the most recently used; `undefined` when there is none.
	 *  A dead one is dropped, not returned: it must not win recency over live entries. */
	get(key: string): T | undefined;
	set(key: string, value: T): void;
	delete(key: string): void;
	clear(): void;
}

export interface LruOptions<T> {
	/** A value that can answer nothing any more (past every age it may be used at). Such an
	 *  entry is dropped when it is read, and in a sweep of all entries on a write at most once
	 *  per `SWEEP_INTERVAL_MS` of `now`: no timer runs for it. Default: no value dies. */
	isDead?: (value: T) => boolean;
	/** The clock of the sweep interval, epoch ms. Default `Date.now`. */
	now?: () => number;
}

/** How often a write looks for dead entries: a scan of every entry, cheap at the sizes used
 *  here, not worth doing on every write. */
const SWEEP_INTERVAL_MS = 60_000;

/** A bounded map; the least recently used entry goes first. Session state of one client
 *  instance (event index, package memo, search memo), so a long-running process cannot grow
 *  it without limit, and with `isDead` does not keep content past the age it may be used at. */
export function createLru<T>(maxEntries: number, options?: LruOptions<T>): Lru<T> {
	/** Insertion order is the LRU order: the first key is the least recently used. */
	const entries = new Map<string, T>();
	const isDead = options?.isDead;
	const now = options?.now ?? Date.now;
	let lastSweep = Number.NEGATIVE_INFINITY;

	function get(key: string): T | undefined {
		const value = entries.get(key);
		if (value === undefined) return undefined;
		entries.delete(key);
		if (isDead?.(value) === true) return undefined;
		entries.set(key, value);
		return value;
	}

	/** Drops every dead entry, at most once per interval (a clock set back sweeps again). */
	function sweep(): void {
		if (isDead === undefined) return;
		const at = now();
		if (at >= lastSweep && at - lastSweep < SWEEP_INTERVAL_MS) return;
		lastSweep = at;
		for (const [key, value] of entries) if (isDead(value)) entries.delete(key);
	}

	function set(key: string, value: T): void {
		sweep();
		entries.delete(key);
		entries.set(key, value);
		while (entries.size > maxEntries) {
			const oldest = entries.keys().next();
			if (oldest.done === true) break;
			entries.delete(oldest.value);
		}
	}

	return {
		get,
		set,
		delete: (key) => void entries.delete(key),
		clear: () => entries.clear(),
	};
}
