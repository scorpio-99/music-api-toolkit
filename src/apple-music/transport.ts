import {
	backoffDelay,
	neverStale,
	parseRetryAfter,
	redactUrl,
	requestJson,
	retryAfterExceeds,
	sleep,
	type Cache,
	type FetchLike,
	type Logger,
	type Semaphore,
} from '../core/index';
import {
	APPLE_MUSIC_PROVIDER,
	AppleMusicError,
	AppleMusicRateLimitError,
	isEmptyRelationshipAnswer,
	parseAppleMusicErrorBody,
} from './errors';
import type {
	AppleMusicPriority,
	AppleMusicRequestOptions,
	AppleMusicRetryPolicy,
	AppleMusicTtlConfig,
} from './options';
import type { TokenState } from './token-state';

/** Bumped only when the library changes WHAT it stores under a key. */
const KEY_PREFIX = 'apple-music:v1';

const PRIORITY_RANK: ReadonlyMap<unknown, number> = new Map<AppleMusicPriority, number>([
	['high', 0],
	['normal', 1],
	['low', 2],
]);

const STOREFRONT_PATTERN = /^[a-z]{2}$/;
const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export type QueryValue = string | number | readonly (string | number)[] | null | undefined;
export type Query = Record<string, QueryValue>;

export interface TransportRequest {
	/** `catalog` (default): `/v1/catalog/{storefront}{path}`. `global`: `/v1{path}`, for the
	 *  routes that live outside a storefront. */
	root?: 'catalog' | 'global';
	/** Starts with `/`, carries no query string. */
	path: string;
	query?: Query;
	options?: AppleMusicRequestOptions;
	/** `null`: not cached unless the call passes `cache: { ttlMs }`. */
	ttlMs: number | null;
	/** Which 404 is an answer rather than a failure. `resource`: any 404 is `null`.
	 *  `relationship`: 404 with code 40403 is the envelope `{ data: [] }`, any other 404 is
	 *  `null`. A `null` is remembered for `ttl.notFoundMs` only. Default: every 404 throws. */
	miss?: 'resource' | 'relationship';
	/** `true` for the escape hatch: the answer is filed under a key of its own, so a caller who
	 *  asked for Apple's document never reads what a typed method stored in its place (a
	 *  remembered miss, a synthetic empty page). */
	raw?: boolean;
	/** `false` for an ok answer that cannot be true (an empty chart): returned, not stored. */
	shouldStore?: (envelope: unknown) => boolean;
	/** `false` keeps a high-cardinality key (a typed search term) out of durable storage. */
	persist?: boolean;
}

export interface Transport {
	readonly logger: Logger;
	readonly ttl: Readonly<AppleMusicTtlConfig>;
	/** The storefront a call with these options goes to. Validates. */
	storefrontOf(options?: AppleMusicRequestOptions): string;
	/** The parsed envelope as Apple sent it, or what `miss` names for a 404. Callers treat it
	 *  as read-only: the cache may hand every caller the same object. */
	get(request: TransportRequest): Promise<unknown>;
}

export interface TransportConfig {
	fetch: FetchLike;
	cache: Cache;
	logger: Logger;
	semaphore: Semaphore;
	tokens: TokenState;
	baseUrl: string;
	storefront: string;
	language: string | undefined;
	timeoutMs: number;
	retry: AppleMusicRetryPolicy;
	ttl: AppleMusicTtlConfig;
}

export function assertStorefront(storefront: unknown): asserts storefront is string {
	if (typeof storefront !== 'string' || !STOREFRONT_PATTERN.test(storefront)) {
		throw new TypeError(
			`apple-music: a storefront is two lower-case letters ('us', 'gb'), got ${JSON.stringify(storefront)}.`,
		);
	}
}

export function assertLanguage(language: unknown): asserts language is string {
	if (typeof language !== 'string' || !LANGUAGE_PATTERN.test(language)) {
		throw new TypeError(
			`apple-music: a language is a tag like 'en-GB' or 'de-DE', got ${JSON.stringify(language)}.`,
		);
	}
}

/** A per-call `cache: { ttlMs }`. 0 is valid: the answer is fetched and not stored. A negative
 *  or non-finite value has no meaning a cache agrees on (one stores nothing, another forever). */
function assertPerCallTtl(cache: unknown): void {
	const ttlMs = (cache as { ttlMs?: unknown } | null)?.ttlMs;
	if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 0) {
		throw new RangeError(
			`apple-music: \`cache.ttlMs\` must be a finite number >= 0, got ${String(ttlMs)}.`,
		);
	}
}

/** An id as a path segment. */
export function idSegment(id: unknown): string {
	const text = typeof id === 'number' ? String(id) : id;
	if (typeof text !== 'string' || text.trim() === '') {
		throw new TypeError(
			`apple-music: an id must be a non-empty string or a number, got ${JSON.stringify(id)}.`,
		);
	}
	return encodeURIComponent(text.trim());
}

function encodeValue(value: string | number): string {
	// Spaces as `+`, the form the search endpoints are documented with.
	return encodeURIComponent(String(value)).replace(/%20/g, '+');
}

/** `name=value` pairs sorted by name; list values de-duplicated, sorted and comma-joined, so
 *  the order a caller lists `types` or `ids` in changes neither the URL nor the cache key. */
export function canonicalQuery(query: Query | undefined): string {
	if (!query) return '';
	const pairs: string[] = [];
	for (const name of Object.keys(query).sort()) {
		const value = query[name];
		if (value === undefined || value === null) continue;
		if (typeof value === 'string' || typeof value === 'number') {
			if (value === '') continue;
			pairs.push(`${encodeValue(name)}=${encodeValue(value)}`);
			continue;
		}
		const list = [...new Set(value.map(String))].filter((entry) => entry !== '').sort();
		if (list.length === 0) continue;
		pairs.push(`${encodeValue(name)}=${list.map(encodeValue).join(',')}`);
	}
	return pairs.join('&');
}

/** An ok answer that must not be stored travels through the cache as a throw: the one thing
 *  every `Cache` implementation is bound never to keep. */
class Unstored extends Error {
	readonly value: unknown;

	constructor(value: unknown) {
		super('apple-music: answer not stored');
		// Without this, a toolchain that compiles classes to ES5 breaks `instanceof`.
		Object.setPrototypeOf(this, new.target.prototype);
		this.value = value;
	}
}

interface Target {
	url: string;
	/** What follows the storefront, without the query (a search term is no part of an error,
	 *  a log line or a callback payload). */
	path: string;
	storefront: string;
	key: string;
}

interface Flight {
	rank: number;
	/** `reading`: the cache has not asked for a fetch (yet). `queued`: waiting for a slot.
	 *  `started`: the first attempt holds or has held a slot. */
	state: 'reading' | 'queued' | 'started';
}

/** The ONE request pipeline of a client: URL, token, slot, timeout, retries, the 401 lane,
 *  error mapping, cache and in-flight sharing. All state lives in the returned object. */
export function createTransport(config: TransportConfig): Transport {
	const { fetch, cache, logger, semaphore, tokens, retry, ttl } = config;
	const retryStatuses = new Set(retry.retryStatuses);
	/** The cached requests in flight that THIS transport started, by key. */
	const flights = new Map<string, Flight>();

	function storefrontOf(options?: AppleMusicRequestOptions): string {
		const storefront = options?.storefront ?? config.storefront;
		assertStorefront(storefront);
		return storefront;
	}

	function resolve(request: TransportRequest): Target {
		const { options } = request;
		const catalog = request.root !== 'global';
		const storefront = catalog ? storefrontOf(options) : '';

		const query: Query = { ...request.query };
		// A `next` href may carry the language it was produced with; an explicit choice wins.
		const carried = typeof query.l === 'string' && query.l !== '' ? query.l : undefined;
		delete query.l;
		let language = options?.language === null ? undefined : (options?.language ?? config.language);
		if (options?.language !== null) language ??= carried;
		if (language !== undefined) assertLanguage(language);

		const keyed = canonicalQuery(query);
		const sent = canonicalQuery(language === undefined ? query : { ...query, l: language });
		const { path } = request;
		const scope = `${request.raw === true ? 'raw:' : ''}${catalog ? storefront : '-'}`;
		return {
			url: `${config.baseUrl}/v1${catalog ? `/catalog/${storefront}` : ''}${path}${sent === '' ? '' : `?${sent}`}`,
			path,
			storefront,
			// Storefront and language are segments of their own: an answer for one country or
			// one language must never serve a request for another.
			key: `${KEY_PREFIX}:${scope}:${language ?? '-'}:${request.path}?${keyed}`,
		};
	}

	function failure(target: Target, status: number, body: unknown, retryAfterMs: number | undefined): Error {
		const { code, title, detail } = parseAppleMusicErrorBody(body);
		const label = `apple-music: HTTP ${status}${code === undefined ? '' : ` (${code})`}`;
		// Built from the path without its query: neither the token nor a header ever reaches a
		// message, and neither does what a user typed into a search.
		const message = `${label}${title === undefined ? '' : ` ${title}`} on ${redactUrl(target.path)}`;
		const fields = {
			status,
			url: target.url,
			path: target.path,
			storefront: target.storefront,
			code,
			title,
			detail,
			retryAfterMs,
		};
		// Both classes carry the same fields; the 429 one sits under core's `RateLimitError`.
		return status === 429
			? new AppleMusicRateLimitError(message, fields)
			: new AppleMusicError(message, fields);
	}

	async function execute(
		target: Target,
		rank: number,
		miss: TransportRequest['miss'],
		onStart?: () => void,
	): Promise<unknown> {
		let renewed = false;
		/** Set after a renewal: the repeat goes out with exactly the token it produced. */
		let nextToken: string | undefined;
		let attempt = 0;

		for (;;) {
			// Asked for BEFORE the slot: a supplier that is slow to answer, or never does, holds
			// up its own callers and not the queue behind them.
			const token = nextToken ?? (await tokens.current());
			nextToken = undefined;
			let sentToken = token;
			// One slot per ATTEMPT: it is given back before a back-off or a renewal starts,
			// and the repeat queues again at the caller's priority. A sleeping request must
			// not hold up the others.
			const response = await semaphore.run(() => {
				// The wait for the slot may have outlasted the token: the one held by then wins.
				const latest = tokens.latest(token);
				// Being renewed right now: the slot goes back at once, and the wait for the new
				// token happens outside it.
				if (latest === undefined) return Promise.resolve(null);
				onStart?.();
				sentToken = latest;
				return requestJson(fetch, {
					provider: APPLE_MUSIC_PROVIDER,
					url: target.url,
					headers: { Authorization: `Bearer ${sentToken}` },
					timeoutMs: config.timeoutMs,
				});
			}, rank);
			if (response === null) continue;
			if (response.ok) return response.data;

			const { status } = response;
			const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));

			// Expired or revoked: a pause cannot fix it. One renewal, outside the retry budget.
			if (status === 401 && !renewed) {
				renewed = true;
				const fresh = await tokens.renew(sentToken, target.path);
				if (fresh !== null) {
					nextToken = fresh;
					continue;
				}
			} else if (
				status !== 401 &&
				retryStatuses.has(status) &&
				attempt + 1 < retry.maxAttempts &&
				// Told to stay away for longer than this client is willing to wait: a repeat after
				// the capped delay is one more request the server has said it will refuse. The
				// failure surfaces with its `retryAfterMs` instead.
				!retryAfterExceeds(retryAfterMs, retry.maxDelayMs)
			) {
				const delay = backoffDelay(attempt, {
					baseMs: retry.baseDelayMs,
					maxMs: retry.maxDelayMs,
					jitterMs: retry.jitterMs,
					retryAfterMs,
				});
				logger.debug('apple-music: retrying', {
					status,
					path: redactUrl(target.path),
					attempt,
					delayMs: delay,
				});
				attempt++;
				await sleep(delay);
				continue;
			}

			const { code } = parseAppleMusicErrorBody(response.data);
			if (status === 404 && miss === 'resource') return null;
			if (miss === 'relationship' && isEmptyRelationshipAnswer(status, code)) return { data: [] };
			// Any other 404 of a relationship route (an artist id this storefront does not carry)
			// is "none" as well. Thrown, it would never be remembered and a sweep over many
			// artists would ask again for each of them every time.
			if (status === 404 && miss === 'relationship') return null;

			// Without the query: a search term is not for a log line.
			const context = { status, code, path: redactUrl(target.path) };
			// 404 + 40403 is an expected answer wherever it appears, not a fault worth a warning.
			if (isEmptyRelationshipAnswer(status, code))
				logger.debug('apple-music: empty relationship', context);
			else logger.warn('apple-music: request failed', context);
			throw failure(target, status, response.data, retryAfterMs);
		}
	}

	async function get(request: TransportRequest): Promise<unknown> {
		const target = resolve(request);
		const options = request.options;
		const rank = PRIORITY_RANK.get(options?.priority ?? 'normal');
		if (rank === undefined) {
			throw new TypeError(`apple-music: unknown priority ${JSON.stringify(options?.priority)}.`);
		}
		const perCall = options?.cache;
		if (perCall !== undefined && perCall !== false) assertPerCallTtl(perCall);
		const ttlMs = perCall === undefined || perCall === false ? request.ttlMs : perCall.ttlMs;
		if (perCall === false || ttlMs === null) return execute(target, rank, request.miss);

		const missTtlMs = perCall === undefined ? Math.min(ttl.notFoundMs, ttlMs) : ttlMs;
		const owner = flights.get(target.key);
		// Joining would hand this caller the owner's place in the queue. The semaphore cannot
		// promote a waiter, so a caller that outranks an owner still waiting for its slot
		// sends its own request instead. The owner stores the answer; this one does not.
		if (owner !== undefined && owner.state === 'queued' && rank < owner.rank) {
			// The queued owner may be a `refresh` of an entry that is still fresh. That entry
			// answers a reader; only a reader that asked for the network itself goes there.
			if (options?.refresh !== true) {
				const stored = await cache.peek<unknown>(target.key).catch(() => null);
				if (stored !== null && stored.ageMs < (stored.value === null ? missTtlMs : ttlMs)) {
					return stored.value;
				}
			}
			return execute(target, rank, request.miss);
		}
		let flight: Flight | undefined;
		if (owner === undefined) {
			flight = { rank, state: 'reading' };
			flights.set(target.key, flight);
		}

		try {
			return await cache.wrap<unknown>(
				target.key,
				ttlMs,
				async () => {
					if (flight) flight.state = 'queued';
					const envelope = await execute(target, rank, request.miss, () => {
						if (flight) flight.state = 'started';
					});
					if (envelope !== null && request.shouldStore?.(envelope) === false) {
						logger.debug('apple-music: answer not stored', { path: redactUrl(target.path) });
						throw new Unstored(envelope);
					}
					return envelope;
				},
				{
					refresh: options?.refresh === true,
					persist: request.persist,
					ttlFor: (value) => (value === null ? missTtlMs : ttlMs),
					// A failure always surfaces: an outage must not be papered over with an old
					// answer the caller cannot tell from a fresh one.
					staleIfError: neverStale,
				},
			);
		} catch (error) {
			if (error instanceof Unstored) return error.value;
			throw error;
		} finally {
			if (flight !== undefined && flights.get(target.key) === flight) flights.delete(target.key);
		}
	}

	return { logger, ttl, storefrontOf, get };
}
