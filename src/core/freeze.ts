/** Roots `deepFreeze` has finished: a second call on one of them, or on a value that holds
 *  one, does not walk that tree again. Weak, so a dropped value is not kept alive here. */
const frozenRoots = new WeakSet<object>();

function isPlainContainer(value: object): boolean {
	if (Array.isArray(value)) return true;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function freezeTree(root: object): void {
	// A list of open values, not recursion: an answer nested some ten thousand levels deep
	// overflows the stack. The set ends the walk on a value that holds itself.
	const found = new Set<object>();
	const open: unknown[] = [root];
	while (open.length > 0) {
		const value = open.pop();
		if (typeof value !== 'object' || value === null || frozenRoots.has(value)) continue;
		if (found.has(value) || !isPlainContainer(value)) continue;
		found.add(value);
		for (const key of Object.keys(value)) open.push((value as Record<string, unknown>)[key]);
	}
	// Only after the whole walk: one that throws (a getter) leaves nothing half frozen.
	for (const value of found) Object.freeze(value);
}

/**
 * THE rule for results that come from a cache, for every module of this package:
 *
 * A value is deep-frozen when it is stored (the fetcher's result, before `Cache.wrap` keeps
 * it) and when it is read back (an injected cache may hand out a copy of its own), and every
 * caller then gets that frozen value as it is, never a copy. Callers that join one request,
 * and every later read inside the TTL, share one object; a caller that wants to change a
 * result copies it first. Writing to a frozen result throws in strict-mode code and does
 * nothing elsewhere, so no caller can change what the next caller is answered with.
 *
 * Why freezing and not copying: freezing walks a value once per network read; a copy costs
 * the same walk plus the allocation on EVERY read, cache hits included. Measured on a 1 MB
 * JSON value (Node 22): a first freeze 3 to 7 ms, a repeated freeze of the same value under
 * 0.01 ms, a JSON copy 11 ms and `structuredClone` 16 ms per read (`structuredClone` is also
 * missing on some mobile runtimes).
 *
 * Plain objects (prototype `Object.prototype` or `null`) and arrays are frozen, all the way
 * down; anything else (a `Map`, a `Date`, a class instance) is left as it is, contents
 * included, because cached values are JSON by the `Cache` contract and freezing a foreign
 * object can break it. Returns `value` itself.
 */
export function deepFreeze<T>(value: T): T {
	if (typeof value !== 'object' || value === null) return value;
	freezeTree(value);
	frozenRoots.add(value);
	return value;
}
