export interface Lru<T> {
	get(key: string): T | undefined;
	set(key: string, value: T): void;
	delete(key: string): void;
	clear(): void;
}

/** A bounded map; the least recently used entry goes first. Session state of one client
 *  instance (event index, package memo, search memo), so a long-running process cannot grow
 *  it without limit. */
export function createLru<T>(maxEntries: number): Lru<T> {
	/** Insertion order is the LRU order: the first key is the least recently used. */
	const entries = new Map<string, T>();

	function get(key: string): T | undefined {
		const value = entries.get(key);
		if (value === undefined) return undefined;
		entries.delete(key);
		entries.set(key, value);
		return value;
	}

	function set(key: string, value: T): void {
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
