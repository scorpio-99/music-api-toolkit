import { deepFreeze, redactUrl, type Cache, type CachePeek, type Logger } from '../core/internal';
import { isEmptyList } from './transport-answers';
import type { Target, TransportRequest } from './transport-types';
import { perCallTtlMs } from './validate';

// The cache side of a read: the lifetime it applies, what it finds stored, and how long an
// answer is kept.

/** The lifetime a cached read applies: `ttlMs` for an answer, `missTtlMs` for a remembered
 *  miss. */
export interface Lifetime {
	ttlMs: number;
	missTtlMs: number;
}

/** The lifetime a read with these options applies: `null` for a read that is not cached.
 *  `notFoundMs` is the client's `ttl.notFoundMs`. */
export function lifetimeOf(request: TransportRequest, notFoundMs: number): Lifetime | null {
	const perCall = request.options?.cache;
	if (perCall === false) return null;
	const ttlMs = perCall === undefined ? request.ttlMs : perCallTtlMs(perCall);
	if (ttlMs === null) return null;
	return { ttlMs, missTtlMs: perCall === undefined ? Math.min(notFoundMs, ttlMs) : ttlMs };
}

/** How long `value` counts as the answer of `request` under `lifetime`. */
function keptFor(request: TransportRequest, lifetime: Lifetime, value: unknown): number {
	const isMiss = value === null || (request.emptyIsMiss === true && isEmptyList(value));
	return isMiss ? lifetime.missTtlMs : lifetime.ttlMs;
}

/** The stored answer of `target` (a remembered miss is `null`) with its age, when it is fresh
 *  under `lifetime`, else `undefined`. Never fetches; not a use of the entry. */
export async function freshStored(
	cache: Cache,
	target: Target,
	request: TransportRequest,
	lifetime: Lifetime,
): Promise<CachePeek<unknown> | undefined> {
	const stored = await cache.peek(target.key).catch(() => null);
	if (stored === null || stored.value === undefined) return undefined;
	if (stored.ageMs >= keptFor(request, lifetime, stored.value)) return undefined;
	return { value: deepFreeze(stored.value), ageMs: stored.ageMs };
}

/**
 * What a cached read finds before it joins or starts a fetch. A per-call `cache: { ttlMs }`
 * is this call's lifetime for reading as well: an entry older than it is no answer here,
 * however long it was stored for, and the read then refreshes. And the cache joins a reader
 * to whatever is in flight for its key, which may be a `refresh` of an entry that is still
 * fresh: such an entry answers a reader; only one that asked for the network itself waits
 * for it.
 */
export async function lookFirst(
	cache: Cache,
	target: Target,
	request: TransportRequest,
	lifetime: Lifetime,
): Promise<{ answer: unknown } | { refresh: boolean }> {
	const perCall = request.options?.cache;
	const stored = await cache.peek(target.key).catch(() => null);
	if (stored !== null && stored.ageMs < keptFor(request, lifetime, stored.value)) {
		return { answer: deepFreeze(stored.value) };
	}
	return { refresh: stored !== null && perCall !== undefined };
}

/** The time to live an answer is stored with: a miss lives `missTtlMs`; an answer the
 *  route marks as not worth keeping (`shouldStore`) is returned and not stored (0). */
export function storedFor(
	logger: Logger,
	target: Target,
	request: TransportRequest,
	lifetime: Lifetime,
	value: unknown,
): number {
	if (request.shouldStore?.(value) === false) {
		logger.debug('apple-music: answer not stored', { path: redactUrl(target.path) });
		return 0;
	}
	return keptFor(request, lifetime, value);
}
