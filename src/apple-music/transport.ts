import {
	backoffDelay,
	parseRetryAfter,
	RateLimitError,
	redactUrl,
	requestJson,
	sleep,
	type Cache,
	type FetchLike,
	type Logger,
	type Semaphore,
} from '../core/index';
import {
	APPLE_MUSIC_PROVIDER,
	AppleMusicError,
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

const PRIORITY_RANK: Readonly<Record<AppleMusicPriority, number>> = { high: 0, normal: 1, low: 2 };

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
	 *  `relationship`: 404 with code 40403 is an empty page. Default: every 404 throws. */
	miss?: 'resource' | 'relationship';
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
	/** The parsed envelope as Apple sent it, or `null` for a `resource` miss. Callers treat it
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

function neverStale(): boolean {
	return false;
}

interface Target {
	url: string;
	/** What follows the storefront, query included: for errors and logs. */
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
		const path = sent === '' ? request.path : `${request.path}?${sent}`;
		return {
			url: `${config.baseUrl}/v1${catalog ? `/catalog/${storefront}` : ''}${path}`,
			path,
			storefront,
			// Storefront and language are segments of their own: an answer for one country or
			// one language must never serve a request for another.
			key: `${KEY_PREFIX}:${catalog ? storefront : '-'}:${language ?? '-'}:${request.path}?${keyed}`,
		};
	}

	function failure(target: Target, status: number, body: unknown, retryAfterMs: number | undefined): Error {
		const { code, title, detail } = parseAppleMusicErrorBody(body);
		const label = `apple-music: HTTP ${status}${code === undefined ? '' : ` (${code})`}`;
		// Built from the path only: neither the token nor a header ever reaches a message.
		const message = `${label}${title === undefined ? '' : ` ${title}`} on ${target.path}`;
		if (status === 429) {
			return new RateLimitError(message, {
				provider: APPLE_MUSIC_PROVIDER,
				status,
				url: target.url,
				code,
				retryAfterMs,
			});
		}
		return new AppleMusicError(message, {
			status,
			url: target.url,
			path: target.path,
			storefront: target.storefront,
			code,
			title,
			detail,
			retryAfterMs,
		});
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
			let sentToken = '';
			// One slot per ATTEMPT: it is given back before a back-off or a renewal starts,
			// and the repeat queues again at the caller's priority. A sleeping request must
			// not hold up the others.
			const response = await semaphore.run(async () => {
				onStart?.();
				sentToken = nextToken ?? (await tokens.current());
				nextToken = undefined;
				return requestJson(fetch, {
					provider: APPLE_MUSIC_PROVIDER,
					url: target.url,
					headers: { Authorization: `Bearer ${sentToken}` },
					timeoutMs: config.timeoutMs,
				});
			}, rank);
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
			} else if (status !== 401 && retryStatuses.has(status) && attempt + 1 < retry.maxAttempts) {
				const delay = backoffDelay(attempt, {
					baseMs: retry.baseDelayMs,
					maxMs: retry.maxDelayMs,
					jitterMs: retry.jitterMs,
					retryAfterMs,
				});
				logger.debug('apple-music: retrying', { status, path: target.path, attempt, delayMs: delay });
				attempt++;
				await sleep(delay);
				continue;
			}

			const { code } = parseAppleMusicErrorBody(response.data);
			if (status === 404 && miss === 'resource') return null;
			if (miss === 'relationship' && isEmptyRelationshipAnswer(status, code)) return { data: [] };

			const context = { status, code, path: target.path };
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
		const rank = PRIORITY_RANK[options?.priority ?? 'normal'];
		if (rank === undefined) {
			throw new TypeError(`apple-music: unknown priority ${JSON.stringify(options?.priority)}.`);
		}
		const perCall = options?.cache;
		const ttlMs = perCall === undefined || perCall === false ? request.ttlMs : perCall.ttlMs;
		if (perCall === false || ttlMs === null) return execute(target, rank, request.miss);

		const owner = flights.get(target.key);
		// Joining would hand this caller the owner's place in the queue. The semaphore cannot
		// promote a waiter, so a caller that outranks an owner still waiting for its slot
		// sends its own request instead. The owner stores the answer; this one does not.
		if (owner !== undefined && owner.state === 'queued' && rank < owner.rank) {
			return execute(target, rank, request.miss);
		}
		let flight: Flight | undefined;
		if (owner === undefined) {
			flight = { rank, state: 'reading' };
			flights.set(target.key, flight);
		}

		const missTtlMs = perCall === undefined ? Math.min(ttl.notFound, ttlMs) : ttlMs;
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
