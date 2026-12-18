import { neverStale, type Cache, type CacheWrapOptions } from './cache';
import { callSafely } from './callback';
import { ConfigError, isHttpError } from './errors';

/**
 * Whether a read whose request FAILED may be answered from an older stored copy. One setting,
 * under the name `staleOnError`, on every client of this library that caches:
 *
 * - `never`: a failure always surfaces.
 * - `reads`: a read without `refresh` may be answered from an older copy; a `refresh` that
 *   fails surfaces.
 * - `reads-and-refresh`: a failed `refresh` may be answered from an older copy as well (the
 *   copy stays on screen when a reload fails).
 *
 * Whatever the mode, the copy answers only inside the client's `ttl.maxStaleMs`, a stored miss
 * never answers a failure, a rejected credential (HTTP 401 / 403 of a provider that takes one)
 * never is answered, and every such answer is reported through the client's stale signal. A
 * read that joins an identical request already in flight shares its fetched value; when that
 * request fails, the joining read's own mode and `refresh` decide whether a copy answers it.
 */
export type StaleOnError = 'never' | 'reads' | 'reads-and-refresh';

const STALE_ON_ERROR_MODES: readonly string[] = ['never', 'reads', 'reads-and-refresh'];

/** The `staleOnError` of a factory configuration: `value`, or `fallback` when it is left out.
 *  Anything but the three modes is a `ConfigError` naming `provider`. */
export function resolveStaleOnError(value: unknown, fallback: StaleOnError, provider: string): StaleOnError {
	if (value === undefined) return fallback;
	if (typeof value !== 'string' || !STALE_ON_ERROR_MODES.includes(value)) {
		throw new ConfigError(
			`${provider}: \`staleOnError\` must be 'never', 'reads' or 'reads-and-refresh', got ${shown(value)}.`,
			{ provider },
		);
	}
	return value as StaleOnError;
}

/** `value` as JSON, else its type: `JSON.stringify` throws for a bigint and a circular object,
 *  and a caller is owed the `ConfigError`, not that exception. */
function shown(value: unknown): string {
	try {
		return JSON.stringify(value) ?? typeof value;
	} catch {
		return typeof value;
	}
}

/** Whether `mode` lets an older copy answer the failure of a read made with (`true`) or
 *  without (`false`) `refresh`. */
export function staleOnErrorCovers(mode: StaleOnError, refresh: boolean): boolean {
	return mode === 'reads-and-refresh' || (mode === 'reads' && !refresh);
}

/** HTTP 401 or 403: the provider refused the credential. */
function isCredentialFailure(error: unknown): boolean {
	return isHttpError(error, 401) || isHttpError(error, 403);
}

/** A read was answered from an older stored copy because its request failed: the one stale
 *  signal of every client that caches (`onStale`). */
export interface StaleAnswerEvent {
	/** The module that answered: `wikidata`, `wikipedia`, `apple-music`, `identity`,
	 *  `ticketmaster`. */
	readonly provider: string;
	/** The kind of read the copy answered (`sitelinks`, `biography`, `events:list`, …). An open
	 *  list: each module names its kinds in the documentation of its `onStale`, and a release may
	 *  add one. */
	readonly kind: string;
	/** The cache key of the copy. It names the provider, the kind of read and its subject, and
	 *  never carries a secret. Its shape is internal and may change between releases. */
	readonly key: string;
	/** Time since the copy was stored, at most the client's `ttl.maxStaleMs`. */
	readonly ageMs: number;
	/** The failure the copy answered: what the call would have rejected with. */
	readonly error: unknown;
}

export interface StaleOnErrorWrapOptions<T> extends Omit<CacheWrapOptions<T>, 'staleIfError'> {
	/** The read's mode. */
	staleOnError: StaleOnError;
	/** The oldest copy that may answer a failure, in ms since it was stored; 0 = none. */
	maxStaleMs: number;
	/** The module that reads, for `StaleAnswerEvent.provider`. */
	provider: string;
	/** The kind of read, for `StaleAnswerEvent.kind`. */
	kind: string;
	/** `true` for a provider that takes a credential: a 401 or 403 is then never answered from
	 *  a copy. Leave it out where those statuses say nothing about a credential. */
	credentialed?: boolean | undefined;
	/** Values that say "nothing there" (an empty list, a zero series). A stored one never
	 *  answers a failure; `null` and `undefined` need no naming, the cache refuses them. */
	isMiss?: ((value: T) => boolean) | undefined;
	/** Failures no copy may answer, or none of the age `ageMs` it has when the failure is
	 *  judged, beyond the ones refused here. */
	refuses?: ((error: unknown, ageMs: number) => boolean) | undefined;
	/** Told about every answer from an older copy, before the read resolves. What it throws,
	 *  or rejects with, is dropped: it never fails the read. */
	onStale?: ((event: StaleAnswerEvent) => unknown) | undefined;
}

/** What decides whether a stored copy may answer a failed read, besides the copy itself. */
export interface StaleCopyRule {
	staleOnError: StaleOnError;
	/** The read was made with `refresh`. */
	refresh: boolean;
	maxStaleMs: number;
	/** See `StaleOnErrorWrapOptions.credentialed`. */
	credentialed?: boolean | undefined;
}

/** The package-wide rule for a copy of age `ageMs` and a failure `error`: the mode covers the
 *  read, the copy is inside `maxStaleMs`, and the failure is neither a rejected credential
 *  (`credentialed`) nor an invalid call argument (`TypeError`, `RangeError`: it says nothing
 *  about the provider). Whether the copy is a miss is the caller's to add. */
export function staleCopyMayAnswer(error: unknown, ageMs: number, rule: StaleCopyRule): boolean {
	return (
		staleOnErrorCovers(rule.staleOnError, rule.refresh) &&
		rule.maxStaleMs > 0 &&
		ageMs <= rule.maxStaleMs &&
		!(rule.credentialed === true && isCredentialFailure(error)) &&
		!(error instanceof TypeError || error instanceof RangeError)
	);
}

/**
 * `cache.wrap` under the `staleOnError` rule. With a mode that covers the read (see
 * `staleOnErrorCovers`), a failed fetch is answered from a stored copy when the copy is no
 * older than `maxStaleMs`, is no miss, and the failure is neither a rejected credential
 * (`credentialed`), nor an invalid call argument (`TypeError`, `RangeError`: it says nothing
 * about the provider), nor one `refuses` names; `onStale` is told. In every other case the
 * failure rejects unchanged. The conditions are checked again on each later read the cache
 * answers from that copy while it still holds the failure.
 *
 * Callers that join one fetch in flight share its fetched value. When it fails, each caller is
 * judged under its own options (its mode, `refresh`, `isMiss`, `refuses`), and each caller
 * answered from a copy is reported through its own `onStale`, once.
 */
export async function wrapWithStaleOnError<T>(
	cache: Cache,
	key: string,
	ttlMs: number,
	fetcher: () => Promise<T>,
	options: StaleOnErrorWrapOptions<T>,
): Promise<T> {
	const {
		staleOnError,
		maxStaleMs,
		provider,
		kind,
		credentialed,
		isMiss,
		refuses,
		onStale,
		...wrapOptions
	} = options;
	const rule: StaleCopyRule = {
		staleOnError,
		refresh: wrapOptions.refresh === true,
		maxStaleMs,
		credentialed,
	};
	if (!staleOnErrorCovers(staleOnError, rule.refresh) || !(maxStaleMs > 0)) {
		return cache.wrap<T>(key, ttlMs, fetcher, { ...wrapOptions, staleIfError: neverStale });
	}
	let fetched = false;
	/** The last failure the cache was allowed to answer from a stored copy on this read. */
	let permitted: { error: unknown; ageMs: number } | undefined;
	const value = await cache.wrap<T>(
		key,
		ttlMs,
		async () => {
			const result = await fetcher();
			fetched = true;
			return result;
		},
		{
			...wrapOptions,
			staleIfError: (error, ageMs, copy) => {
				if (!staleCopyMayAnswer(error, ageMs, rule)) return false;
				if (refuses?.(error, ageMs) === true || isMiss?.(copy) === true) return false;
				permitted = { error, ageMs };
				return true;
			},
		},
	);
	// Resolved without a fetched value after the cache asked whether a copy may answer a
	// failure: that copy is the answer.
	if (!fetched && permitted !== undefined && onStale !== undefined) {
		const event: StaleAnswerEvent = { provider, kind, key, ...permitted };
		callSafely(() => onStale(event));
	}
	return value;
}
