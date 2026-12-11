import {
	ParseError,
	backoffDelay,
	deepFreeze,
	parseRetryAfter,
	redactUrl,
	requestJson,
	retryAfterExceeds,
	sleep,
	wrapWithStaleOnError,
	type Cache,
	type FetchLike,
	type JsonResponse,
	type Logger,
	type Semaphore,
	type StaleAnswerEvent,
	type StaleOnError,
} from '../core/index';
import {
	APPLE_MUSIC_PROVIDER,
	AppleMusicError,
	AppleMusicRateLimitError,
	isEmptyRelationshipAnswer,
	parseAppleMusicErrorBody,
} from './errors';
import type {
	AppleMusicRequestPriority,
	AppleMusicReadOptions,
	AppleMusicRetryPolicy,
	AppleMusicTtlConfig,
} from './options';
import type { SecretScrubber } from './secrets';
import type { TokenState } from './token-state';

/** The version segment of every key: bumped only when the library changes WHAT it stores. */
const KEY_VERSION = 'v1';

const PRIORITY_RANK: ReadonlyMap<unknown, number> = new Map<AppleMusicRequestPriority, number>([
	['high', 0],
	['normal', 1],
	['low', 2],
]);

const STOREFRONT_PATTERN = /^[a-z]{2}$/;
const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

type QueryValue = string | number | readonly (string | number)[] | null | undefined;
export type Query = Record<string, QueryValue>;

interface TransportRequest {
	/** `catalog` (default): `/v1/catalog/{storefront}{path}`. `global`: `/v1{path}`, for the
	 *  routes that live outside a storefront. */
	root?: 'catalog' | 'global';
	/** Starts with `/`, carries no query string. */
	path: string;
	query?: Query;
	options?: AppleMusicReadOptions;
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
	/** The member an ok answer of this route must carry: `data` (an array) for the resource,
	 *  list and relationship routes, `results` (an object) for search and charts. Anything else
	 *  (a gateway's own JSON, a JSON `null`) is a `ParseError`, never stored: read as an empty
	 *  answer it would be remembered as "not there". Left out by the escape hatch only. */
	expect?: 'data' | 'results';
}

export interface Transport {
	/** Guarded: it neither throws nor prints a token. */
	readonly logger: Logger;
	/** Scheme, host and any path prefix every request goes to, without a trailing slash. */
	readonly baseUrl: string;
	readonly ttl: Readonly<AppleMusicTtlConfig>;
	/** The storefront a call with these options goes to. Validates. */
	storefrontOf(options?: AppleMusicReadOptions): string;
	/** The parsed envelope as Apple sent it, or what `miss` names for a 404; deep-frozen
	 *  (core's `deepFreeze` rule): the cache hands every caller the same object. */
	get(request: TransportRequest): Promise<unknown>;
}

interface TransportConfig {
	fetch: FetchLike;
	cache: Cache;
	logger: Logger;
	semaphore: Semaphore;
	tokens: TokenState;
	secrets: SecretScrubber;
	baseUrl: string;
	storefront: string;
	language: string | undefined;
	timeoutMs: number;
	retry: AppleMusicRetryPolicy;
	ttl: AppleMusicTtlConfig;
	staleOnError: StaleOnError;
	onStale: ((event: StaleAnswerEvent) => unknown) | undefined;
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

/** An id as the caller means it: trimmed and validated, not yet encoded. */
export function idText(id: unknown): string {
	const text = typeof id === 'number' ? String(id) : id;
	if (typeof text !== 'string' || text.trim() === '') {
		throw new TypeError(
			`apple-music: an id must be a non-empty string or a number, got ${JSON.stringify(id)}.`,
		);
	}
	const trimmed = text.trim();
	// As a path segment a fetch resolves `.` and `..`: the request would leave the resource.
	if (trimmed === '.' || trimmed === '..') {
		throw new TypeError(`apple-music: ${JSON.stringify(trimmed)} is not an id.`);
	}
	try {
		encodeURIComponent(trimmed);
	} catch {
		// A lone surrogate has no UTF-8 form, in a path or in a query.
		throw new TypeError(`apple-music: an id must be well-formed text, got ${JSON.stringify(id)}.`);
	}
	return trimmed;
}

/** An id as a path segment. */
export function idSegment(id: unknown): string {
	return encodeURIComponent(idText(id));
}

function encodeValue(value: string | number): string {
	// Spaces as `+`. A comma stays literal: it is the list separator of Apple's parameters
	// (`ids`, `types`, `include`), and a list that arrives as one string (a `next` href, a path
	// handed to `request`) must go out in the form a list is sent in.
	return encodeURIComponent(String(value)).replace(/%20/g, '+').replace(/%2C/gi, ',');
}

/** `name=value` pairs sorted by name; list values de-duplicated, sorted and comma-joined, so
 *  the order a caller lists `types` or `ids` in changes neither the URL nor the cache key. */
function canonicalQuery(query: Query | undefined): string {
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

/** An envelope that lists nothing (an empty relationship page): a remembered "none". */
function isEmptyList(envelope: unknown): boolean {
	const data = (envelope as { data?: unknown } | null)?.data;
	return Array.isArray(data) && data.length === 0;
}

/** Whether an ok answer has the member its route promises (`TransportRequest.expect`). */
function hasExpectedShape(envelope: unknown, expect: 'data' | 'results'): boolean {
	if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) return false;
	const member = (envelope as Record<string, unknown>)[expect];
	if (expect === 'data') return Array.isArray(member);
	return typeof member === 'object' && member !== null && !Array.isArray(member);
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

/** What an attempt's second queue entry answers with when the first one already ran it. */
const SLOT_NOT_NEEDED = Symbol('apple-music: slot not needed');

interface Target {
	url: string;
	/** What follows the storefront, without the query (a search term is no part of an error,
	 *  a log line or a callback payload). */
	path: string;
	storefront: string;
	key: string;
}

/** The readers of one cache key that are under way together. The cache lets them share one
 *  fetch; this is what lets that fetch wait in the queue as its most urgent reader. */
interface Flight {
	/** The best (lowest) rank among the readers so far. */
	rank: number;
	readers: number;
	/** One per attempt that is waiting for a slot: called with a better rank, it queues the
	 *  attempt again at that rank. */
	waiting: Set<(rank: number) => void>;
}

/** The ONE request pipeline of a client: URL, token, slot, timeout, retries, the 401 lane,
 *  error mapping, cache and in-flight sharing. All state lives in the returned object. */
export function createTransport(config: TransportConfig): Transport {
	const { fetch, cache, logger, semaphore, tokens, secrets, retry, ttl } = config;
	const retryStatuses = new Set(retry.retryStatuses);
	/** The cached reads under way in THIS transport, by key. */
	const flights = new Map<string, Flight>();

	function storefrontOf(options?: AppleMusicReadOptions): string {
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
		const scope = request.raw === true ? 'raw' : 'catalog';
		return {
			url: `${config.baseUrl}/v1${catalog ? `/catalog/${storefront}` : ''}${path}${sent === '' ? '' : `?${sent}`}`,
			path,
			storefront,
			// Storefront and language are segments of their own: an answer for one country or
			// one language must never serve a request for another.
			key: `${APPLE_MUSIC_PROVIDER}:${scope}:${KEY_VERSION}:${catalog ? storefront : '-'}:${language ?? '-'}:${request.path}?${keyed}`,
		};
	}

	function failure(target: Target, status: number, body: unknown, retryAfterMs: number | undefined): Error {
		// The body is the server's text: a gateway that echoes the `Authorization` header would
		// otherwise put the token into the message and the fields.
		const parsed = parseAppleMusicErrorBody(body);
		const code = parsed.code === undefined ? undefined : secrets.text(parsed.code);
		const title = parsed.title === undefined ? undefined : secrets.text(parsed.title);
		const detail = parsed.detail === undefined ? undefined : secrets.text(parsed.detail);
		const label = `apple-music: HTTP ${status}${code === undefined ? '' : ` (${code})`}`;
		// Built from the path without its query: what a user typed into a search never reaches
		// a message.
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

	/** One attempt in a request slot. An attempt of a shared flight can be queued again at a
	 *  better rank while it waits (the semaphore cannot move a waiter): whichever entry gets a
	 *  slot first runs it, the other gives its slot straight back. */
	function inSlot<T>(task: () => Promise<T>, rank: number, flight: Flight | undefined): Promise<T> {
		if (flight === undefined) return semaphore.run(task, rank);
		const { waiting } = flight;
		return new Promise<T>((resolve, reject) => {
			let started = false;
			function enter(at: number): void {
				semaphore
					.run((): Promise<T | typeof SLOT_NOT_NEEDED> => {
						if (started) return Promise.resolve(SLOT_NOT_NEEDED);
						started = true;
						waiting.delete(enter);
						return task();
					}, at)
					.then((value) => {
						if (value !== SLOT_NOT_NEEDED) resolve(value);
					}, reject);
			}
			waiting.add(enter);
			// The flight's rank at this moment: a reader may have joined since the first attempt.
			enter(flight.rank);
		});
	}

	function retryAfterOf(response: JsonResponse): number | undefined {
		try {
			return parseRetryAfter(response.headers.get('retry-after'));
		} catch {
			// A header bag that throws has no usable figure.
			return undefined;
		}
	}

	async function execute(
		target: Target,
		rank: number,
		request: Pick<TransportRequest, 'miss' | 'expect'>,
		flight?: Flight,
	): Promise<unknown> {
		const { miss, expect } = request;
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
			// One slot per ATTEMPT: it is given back before a back-off or a renewal starts, and
			// the repeat queues again. A sleeping request must not hold up the others.
			const response = await inSlot(
				() => {
					// The wait for the slot may have outlasted the token: the one held by then wins.
					const latest = tokens.latest(token);
					// Being renewed right now: the slot goes back at once, and the wait for the new
					// token happens outside it.
					if (latest === undefined) return Promise.resolve(null);
					sentToken = latest;
					return requestJson(fetch, {
						provider: APPLE_MUSIC_PROVIDER,
						url: target.url,
						headers: { Authorization: `Bearer ${sentToken}` },
						timeoutMs: config.timeoutMs,
						// A fetch implementation may quote the request headers in what it throws,
						// and a body that is not JSON may quote them back. Every token of this
						// client, not only the one sent: a late failure may name an earlier one.
						secrets: secrets.list(),
					});
				},
				rank,
				flight,
			);
			if (response === null) continue;
			if (response.ok) {
				// Checked here, before `null` can mean anything: a JSON `null` is no 404.
				if (expect !== undefined && !hasExpectedShape(response.data, expect)) {
					throw shapeError(target, expect);
				}
				return response.data;
			}

			const { status } = response;
			const retryAfterMs = retryAfterOf(response);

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
				attempt + 1 < retry.attempts &&
				// Told to stay away for longer than this client is willing to wait: a repeat after
				// the capped delay is one more request the server has said it will refuse. The
				// failure surfaces with its `retryAfterMs` instead, unless the caller chose the
				// capped wait (`backoffDelay` cuts the figure to `maxDelayMs`).
				(retry.onLongRetryAfter === 'clamp' || !retryAfterExceeds(retryAfterMs, retry.maxDelayMs))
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

	/** An ok answer without the member its route promises: thrown, so nothing stores it. */
	function shapeError(target: Target, expect: 'data' | 'results'): ParseError {
		logger.warn('apple-music: an ok answer without its document', {
			path: redactUrl(target.path),
			expected: expect,
		});
		return new ParseError(
			`apple-music: the answer on ${redactUrl(target.path)} has no \`${expect}\` member`,
			{ provider: APPLE_MUSIC_PROVIDER, url: target.url },
		);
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
		if (perCall === false || ttlMs === null) return deepFreeze(await execute(target, rank, request));

		const missTtlMs = perCall === undefined ? Math.min(ttl.notFoundMs, ttlMs) : ttlMs;
		const explicitRefresh = options?.refresh === true;
		let refresh = explicitRefresh;
		let flight = flights.get(target.key);
		// A per-call `cache: { ttlMs }` is this call's lifetime for reading as well: an entry
		// older than it is no answer here, however long it was stored for. And the cache joins a
		// reader to whatever is in flight for its key, which may be a `refresh` of an entry that
		// is still fresh: such an entry answers a reader; only one that asked for the network
		// itself waits for it.
		if (!refresh && (perCall !== undefined || flight !== undefined)) {
			const stored = await cache.peek<unknown>(target.key).catch(() => null);
			if (stored !== null && stored.ageMs < (stored.value === null ? missTtlMs : ttlMs)) {
				return deepFreeze(stored.value);
			}
			if (stored !== null && perCall !== undefined) refresh = true;
			flight = flights.get(target.key);
		}
		// A reader of a key in flight JOINS that flight, whatever its priority: one key is one
		// request. What a more urgent reader brings along is its place in the queue.
		if (flight === undefined) {
			flight = { rank, readers: 0, waiting: new Set() };
			flights.set(target.key, flight);
		} else if (rank < flight.rank) {
			flight.rank = rank;
			for (const enter of [...flight.waiting]) enter(rank);
		}
		const shared = flight;
		shared.readers++;

		try {
			// Frozen on the way in and on the way out: an injected cache may hand back a copy.
			const value = await wrapWithStaleOnError<unknown>(
				cache,
				target.key,
				ttlMs,
				async () => {
					// The flight's rank, not this reader's: whoever's fetcher the cache runs, it
					// fetches for all of them.
					const envelope = deepFreeze(await execute(target, shared.rank, request, shared));
					if (envelope !== null && request.shouldStore?.(envelope) === false) {
						logger.debug('apple-music: answer not stored', { path: redactUrl(target.path) });
						throw new Unstored(envelope);
					}
					return envelope;
				},
				{
					refresh,
					persist: request.persist,
					ttlFor: (value) => (value === null ? missTtlMs : ttlMs),
					// By default a failure always surfaces: an outage must not be papered over with
					// an old answer the caller cannot tell from a fresh one.
					// A refresh the per-call lifetime forced is still a plain read for this rule.
					staleOnError:
						refresh && !explicitRefresh && config.staleOnError === 'reads'
							? 'reads-and-refresh'
							: config.staleOnError,
					maxStaleMs: ttl.maxStaleMs,
					credentialed: true,
					// An ok answer that only travels as a throw is no failure to answer.
					refuses: (error) => error instanceof Unstored,
					isMiss: isEmptyList,
					onStale: config.onStale,
				},
			);
			return deepFreeze(value);
		} catch (error) {
			if (error instanceof Unstored) return error.value;
			throw error;
		} finally {
			shared.readers--;
			if (shared.readers === 0 && flights.get(target.key) === shared) flights.delete(target.key);
		}
	}

	return { logger, baseUrl: config.baseUrl, ttl, storefrontOf, get };
}
