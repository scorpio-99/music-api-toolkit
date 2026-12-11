import {
	ParseError,
	backoffDelay,
	createQueueDeadline,
	createQueueTicket,
	deepFreeze,
	parseRetryAfter,
	priorityRank,
	queueBound,
	redactUrl,
	requestJson,
	retryAfterExceeds,
	sleep,
	wrapWithStaleOnError,
	type Cache,
	type FetchLike,
	type JsonResponse,
	type Logger,
	type QueueDeadline,
	type QueueTicket,
	type Semaphore,
	type StaleAnswerEvent,
	type StaleOnError,
	type StallBreaker,
	type Throttle,
	type ThrottleRefusal,
} from '../core/internal';
import type { ResolvedRetry, ResolvedTtl } from './defaults';
import {
	APPLE_MUSIC_PROVIDER,
	AppleMusicError,
	AppleMusicRateLimitError,
	isEmptyRelationshipAnswer,
	parseAppleMusicErrorBody,
} from './errors';
import type { AppleMusicReadOptions } from './options';
import type { SecretScrubber } from './secrets';
import type { TokenState } from './token-state';
import { assertLanguage, assertStorefront, assertTicket, perCallTtlMs, rangeFailure } from './validate';

/** The version segment of every key: bumped only when the library changes WHAT it stores. */
const KEY_VERSION = 'v1';

/** The kind of read an `onStale` event names: the resource family it belongs to. */
export type ReadKind =
	| 'songs'
	| 'albums'
	| 'artists'
	| 'playlists'
	| 'music-videos'
	| 'charts'
	| 'search'
	| 'genres'
	| 'storefronts'
	| 'request';

type QueryValue = string | number | readonly (string | number)[] | null | undefined;
export type Query = Record<string, QueryValue>;

export interface TransportRequest {
	/** The resource family, for the stale signal. */
	kind: ReadKind;
	/** `catalog` (default): `/v1/catalog/{storefront}{path}`. `global`: `/v1{path}`, for the
	 *  routes that live outside a storefront. */
	root?: 'catalog' | 'global';
	/** Starts with `/`, carries no query string. */
	path: string;
	query?: Query | undefined;
	options?: AppleMusicReadOptions | undefined;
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
	readonly ttl: ResolvedTtl;
	/** The storefront a call with these options goes to. Validates. */
	storefrontOf(options?: AppleMusicReadOptions): string;
	/** The parsed envelope as Apple sent it, or what `miss` names for a 404; deep-frozen
	 *  (core's `deepFreeze` rule): the cache hands every caller the same object. */
	get(request: TransportRequest): Promise<unknown>;
	/** The cache key `request` is filed under. Validates like `get`. */
	keyOf(request: TransportRequest): string;
	/** The envelope stored for `request` when a read with its options would be answered from
	 *  it without a request: cached, no `refresh`, fresh under the lifetime that read applies,
	 *  not a remembered miss. Otherwise `undefined`. Never fetches; not a use of the entry. */
	storedFresh(request: TransportRequest): Promise<unknown>;
	/** Which id-list request's answer holds a resource, by the key of that resource's own by-id
	 *  request: a memo of this client (not of the cache), bounded, a hint and never an answer
	 *  by itself — the entry it points to may be gone or expired. */
	readonly batches: BatchIndex;
}

export interface BatchIndex {
	note(byIdKey: string, batch: TransportRequest): void;
	find(byIdKey: string): TransportRequest | undefined;
}

/** Resources a client remembers the id-list request of. Each note is a key of about a hundred
 *  characters and a reference to a request shared by its whole chunk. */
const MAX_BATCH_NOTES = 5_000;

function createBatchIndex(): BatchIndex {
	const notes = new Map<string, TransportRequest>();
	return {
		note(byIdKey, batch) {
			// Insertion order is the eviction order: a key noted again moves to the end.
			notes.delete(byIdKey);
			notes.set(byIdKey, batch);
			if (notes.size > MAX_BATCH_NOTES) {
				const oldest = notes.keys().next();
				if (oldest.done !== true) notes.delete(oldest.value);
			}
		},
		find: (byIdKey) => notes.get(byIdKey),
	};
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
	retry: ResolvedRetry;
	ttl: ResolvedTtl;
	staleOnError: StaleOnError;
	onStale: ((event: StaleAnswerEvent) => unknown) | undefined;
	/** The one pause of the client after a throttle answer (429, 503); its `maxWaitMs` is
	 *  `retry.maxDelayMs`. */
	throttle: Throttle;
	/** Opens after consecutive requests that timed out or lost their connection. */
	breaker: StallBreaker;
	/** The client's queue bound of a request; `false`: none. */
	maxQueueMs: number | false;
}

/** Where the requests of one call queue: its rank, the call they belong to, and how long each
 *  of them may wait for its turn. */
interface CallPlace {
	rank: number;
	/** Without one, each request of the call is placed by its arrival (a call of one request,
	 *  and its repeats). */
	ticket: QueueTicket | undefined;
	maxQueueMs: number | false;
}

/** The lifetime a cached read applies: `ttlMs` for an answer, `missTtlMs` for a remembered
 *  miss. */
interface Lifetime {
	ttlMs: number;
	missTtlMs: number;
}

/** The statuses that say the CLIENT is too fast, not that one request failed: they pause every
 *  request of the client. */
function isThrottleAnswer(status: number): boolean {
	return status === 429 || status === 503;
}

/**
 * `options` with a queue ticket: the caller's own, or a new one for this call. A call that
 * sends several requests (a page walk, the chunks of an id list) passes the result to each of
 * them, so that they keep the call's place in the queue instead of going to the back behind
 * every call that started after it. A `ticket` that is not one from `createQueueTicket` is a
 * `TypeError`.
 */
export function withCallTicket<O extends AppleMusicReadOptions>(options: O | undefined): O {
	const ticket = options?.ticket;
	if (ticket !== undefined) {
		assertTicket(ticket);
		return options as O;
	}
	return { ...options, ticket: createQueueTicket() } as O;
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

/** The answer `miss` names for a non-ok status that is not repeated, or `undefined` when the
 *  status is a failure. Any 404 of a relationship route other than 40403 (an artist id this
 *  storefront does not carry) is "none" as well: thrown, it would never be remembered, and a
 *  sweep over many artists would ask again for each of them every time. */
function missAnswer(
	status: number,
	code: string | undefined,
	miss: TransportRequest['miss'],
): { value: unknown } | undefined {
	if (status === 404 && miss === 'resource') return { value: null };
	if (miss === 'relationship' && isEmptyRelationshipAnswer(status, code)) return { value: { data: [] } };
	if (status === 404 && miss === 'relationship') return { value: null };
	return undefined;
}

/** The back-off before the repeat of attempt number `attempt` (0 first) of a status that is no
 *  throttle answer, or `undefined` when the server asked for a longer pause than a request
 *  waits and the caller did not choose the capped wait (`backoffDelay` cuts the figure to
 *  `maxDelayMs`). */
function retryDelayFor(
	attempt: number,
	retryAfterMs: number | undefined,
	retry: ResolvedRetry,
): number | undefined {
	if (retry.onLongRetryAfter !== 'clamp' && retryAfterExceeds(retryAfterMs, retry.maxDelayMs)) {
		return undefined;
	}
	return backoffDelay(attempt, {
		baseDelayMs: retry.baseDelayMs,
		maxDelayMs: retry.maxDelayMs,
		jitterMs: retry.jitterMs,
		retryAfterMs,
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

/** What one attempt carries to the queue besides its rank. */
interface AttemptPlace {
	ticket: QueueTicket | undefined;
	deadline: QueueDeadline | undefined;
}

/** An answer received, and the token the request that got it was sent with. */
interface Sent {
	response: JsonResponse;
	token: string;
}

/** What to do after an answer that is not ok. */
type Verdict =
	{ kind: 'renew' } | { kind: 'repeat' } | { kind: 'back-off'; delayMs: number } | { kind: 'fail' };

/** The ONE request pipeline of a client: URL, token, throttle, stall breaker, slot, timeout,
 *  retries, the 401 lane, error mapping, cache and in-flight sharing. All state lives in the
 *  returned object. */
export function createTransport(config: TransportConfig): Transport {
	const { fetch, cache, logger, semaphore, tokens, secrets, retry, ttl, throttle, breaker } = config;
	const retryStatuses = new Set(retry.retryStatuses);
	/** The cached reads under way in THIS transport, by key. */
	const flights = new Map<string, Flight>();
	const batches = createBatchIndex();
	/** The status of the throttle answer that started the pause in force: what a request the
	 *  pause refuses reports, as no answer of its own exists. */
	let pausedBy = 429;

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

	/** The rank, ticket and queue bound of a call; a wrong one is a `TypeError` or `RangeError`,
	 *  thrown before anything is queued. */
	function placeOf(options: AppleMusicReadOptions | undefined): CallPlace {
		const rank = priorityRank(options?.priority, APPLE_MUSIC_PROVIDER);
		const given = options?.ticket;
		if (given !== undefined) assertTicket(given);
		const maxQueueMs = queueBound(
			rangeFailure,
			'maxQueueMs',
			options?.maxQueueMs === undefined ? config.maxQueueMs : options.maxQueueMs,
		);
		return { rank, ticket: given, maxQueueMs };
	}

	/** The queue place of one attempt: the call's ticket, and a deadline that starts now. */
	function attemptPlace(call: CallPlace): AttemptPlace {
		return {
			ticket: call.ticket,
			deadline:
				call.maxQueueMs === false
					? undefined
					: createQueueDeadline(call.maxQueueMs, { provider: APPLE_MUSIC_PROVIDER }),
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

	/** The refusal of a request the throttle keeps back for longer than `retry.maxDelayMs`: no
	 *  request is sent, and the error says when one may be. */
	function refuser(target: Target): ThrottleRefusal {
		return (remainingMs) =>
			new AppleMusicRateLimitError(
				`apple-music: not sent, every request is paused after HTTP ${pausedBy} on ${redactUrl(target.path)}`,
				{
					status: pausedBy,
					url: target.url,
					path: target.path,
					storefront: target.storefront,
					retryAfterMs: Math.ceil(remainingMs),
				},
			);
	}

	/** One attempt in a request slot. An attempt of a shared flight can be queued again at a
	 *  better rank while it waits (the semaphore cannot move a waiter): whichever entry gets a
	 *  slot first runs it, the other gives its slot straight back. An entry its queue refuses
	 *  (a spent deadline) ends the attempt, and the other entry then runs nothing either. */
	function inSlot<T>(
		task: () => Promise<T>,
		rank: number,
		place: AttemptPlace,
		flight: Flight | undefined,
	): Promise<T> {
		if (flight === undefined) return semaphore.run(task, { priority: rank, ...place });
		const { waiting } = flight;
		return new Promise<T>((resolve, reject) => {
			let started = false;
			function enter(at: number): void {
				let ran = false;
				semaphore
					.run(
						(): Promise<T | typeof SLOT_NOT_NEEDED> => {
							if (started) return Promise.resolve(SLOT_NOT_NEEDED);
							started = true;
							ran = true;
							waiting.delete(enter);
							return task();
						},
						{ priority: at, ...place },
					)
					.then(
						(value) => {
							if (value !== SLOT_NOT_NEEDED) resolve(value);
						},
						(error: unknown) => {
							if (ran) {
								reject(error);
							} else if (!started) {
								started = true;
								waiting.delete(enter);
								reject(error);
							}
						},
					);
			}
			waiting.add(enter);
			// The flight's rank at this moment: a reader may have joined since the first attempt.
			enter(flight.rank);
		});
	}

	/** A throttle answer pauses every request of the client: those queued wait it out, or are
	 *  refused when it is longer than a request waits (`retry.maxDelayMs`). */
	function noteThrottle(target: Target, status: number, retryAfterMs: number | undefined): void {
		const before = throttle.remainingMs();
		const pauseMs = throttle.throttled(retryAfterMs);
		const left = throttle.remainingMs();
		if (left <= 0) return;
		if (before <= 0) pausedBy = status;
		// No slot is handed out during a pause the queue may sit out: the waiters keep their
		// order and none of them is sent inside it. For a longer one they get their slots and
		// are refused there, at once.
		if (left <= retry.maxDelayMs) semaphore.pause(left);
		if (before <= 0) {
			logger.warn('apple-music: throttled, every request of the client paused', {
				status,
				path: redactUrl(target.path),
				pauseMs,
			});
		}
	}

	/** What follows an answer that is not ok, for attempt number `attempt` (0 first). */
	function verdict(
		status: number,
		attempt: number,
		renewed: boolean,
		retryAfterMs: number | undefined,
	): Verdict {
		// Expired or revoked: a pause cannot fix it. One renewal, outside the retry budget.
		if (status === 401) return renewed ? { kind: 'fail' } : { kind: 'renew' };
		if (!retryStatuses.has(status) || attempt + 1 >= retry.attempts) return { kind: 'fail' };
		if (isThrottleAnswer(status)) {
			// The repeat waits out the client's pause with everyone else, unless that is longer
			// than a request waits: then it is one more request the server has said it will
			// refuse, and the failure surfaces with its `retryAfterMs` instead.
			return throttle.remainingMs() <= retry.maxDelayMs ? { kind: 'repeat' } : { kind: 'fail' };
		}
		// Told to stay away for longer than this client is willing to wait: the failure
		// surfaces with its `retryAfterMs`.
		const delayMs = retryDelayFor(attempt, retryAfterMs, retry);
		return delayMs === undefined ? { kind: 'fail' } : { kind: 'back-off', delayMs };
	}

	/**
	 * The attempt once it holds its slot. What happened while it queued decides before it goes
	 * out: a stalled host, a pause that began meanwhile (waited out here, or refused), a token
	 * replaced or being renewed. `null`: being renewed right now — the slot goes back at once
	 * and the wait for the new token happens outside it. The answer is classified here, still
	 * in the slot: a pause is in force before the slot is handed on, so the request that gets
	 * it next waits instead of going out inside it.
	 */
	async function sendInSlot(
		target: Target,
		token: string,
		refuse: ThrottleRefusal,
		place: AttemptPlace,
	): Promise<Sent | null> {
		breaker.check();
		await throttle.wait(refuse, place);
		breaker.check();
		// The wait for the slot may have outlasted the token: the one held by then wins.
		const toSend = tokens.tokenToSend(token);
		if (toSend === undefined) return null;
		const response = await breaker.observe(() =>
			requestJson(fetch, {
				provider: APPLE_MUSIC_PROVIDER,
				url: target.url,
				headers: { Authorization: `Bearer ${toSend}` },
				timeoutMs: config.timeoutMs,
				// A fetch implementation may quote the request headers in what it throws, and a
				// body that is not JSON may quote them back. Every token of this client, not only
				// the one sent: a late failure may name an earlier one.
				secrets: secrets.list(),
			}),
		);
		if (!response.ok && isThrottleAnswer(response.status)) {
			noteThrottle(target, response.status, retryAfterOf(response));
		} else {
			throttle.answered();
		}
		return { response, token: toSend };
	}

	/** An ok answer, checked before `null` can mean anything: a JSON `null` is no 404. */
	function okAnswer(target: Target, response: JsonResponse, expect: TransportRequest['expect']): unknown {
		if (expect !== undefined && !hasExpectedShape(response.data, expect)) {
			throw shapeError(target, expect);
		}
		return response.data;
	}

	/** The wait before a repeat, logged: a back-off's own delay, or what is left of the pause a
	 *  throttle answer's repeat waits out in the queue. */
	function repeatDelay(target: Target, status: number, attempt: number, next: Verdict): number {
		const delayMs = next.kind === 'back-off' ? next.delayMs : throttle.remainingMs();
		logger.debug('apple-music: retrying', { status, path: redactUrl(target.path), attempt, delayMs });
		return delayMs;
	}

	/**
	 * One request through the whole pipeline, repeats and the 401 renewal included. One slot
	 * per ATTEMPT: it is given back before a back-off or a renewal starts, and the repeat queues
	 * again (with its call's ticket, so in the call's place). A sleeping request must not hold
	 * up the others.
	 */
	async function execute(
		target: Target,
		request: Pick<TransportRequest, 'miss' | 'expect'>,
		call: CallPlace,
		flight?: Flight,
	): Promise<unknown> {
		const refuse = refuser(target);
		let renewed = false;
		/** Set after a renewal: the repeat goes out with exactly the token it produced. */
		let nextToken: string | undefined;
		let attempt = 0;

		for (;;) {
			// Before the token and the queue: a request the client would refuse anyway costs
			// neither a supplier call nor a wait for its turn.
			breaker.check();
			throttle.admit(refuse);
			// Asked for BEFORE the slot: a supplier that is slow to answer, or never does, holds
			// up its own callers and not the queue behind them.
			const token = nextToken ?? (await tokens.current());
			nextToken = undefined;
			// From here on the attempt waits for its turn: that is what `maxQueueMs` bounds.
			const place = attemptPlace(call);
			const sent = await inSlot(
				() => sendInSlot(target, token, refuse, place),
				flight?.rank ?? call.rank,
				place,
				flight,
			);
			if (sent === null) continue;
			const { response } = sent;
			if (response.ok) return okAnswer(target, response, request.expect);

			const retryAfterMs = retryAfterOf(response);
			const next = verdict(response.status, attempt, renewed, retryAfterMs);
			if (next.kind === 'renew') {
				renewed = true;
				const fresh = await tokens.renew(sent.token, target.path);
				if (fresh !== null) {
					nextToken = fresh;
					continue;
				}
			} else if (next.kind === 'repeat' || next.kind === 'back-off') {
				const delayMs = repeatDelay(target, response.status, attempt, next);
				attempt++;
				// A back-off sleeps here, outside the slot; a throttle answer's repeat waits in the
				// queue, where the pause holds everyone.
				if (next.kind === 'back-off') await sleep(delayMs);
				continue;
			}
			// Not repeated: a failed verdict, or a renewal that brought no other token.
			return finalAnswer(target, response, request.miss, retryAfterMs);
		}
	}

	/** A non-ok answer that is not repeated: the answer `miss` names for it, or the failure. */
	function finalAnswer(
		target: Target,
		response: JsonResponse,
		miss: TransportRequest['miss'],
		retryAfterMs: number | undefined,
	): unknown {
		const { status } = response;
		const { code } = parseAppleMusicErrorBody(response.data);
		const answer = missAnswer(status, code, miss);
		if (answer !== undefined) return answer.value;

		// Without the query: a search term is not for a log line.
		const context = { status, code, path: redactUrl(target.path) };
		// 404 + 40403 is an expected answer wherever it appears, not a fault worth a warning.
		if (isEmptyRelationshipAnswer(status, code)) logger.debug('apple-music: empty relationship', context);
		else logger.warn('apple-music: request failed', context);
		throw failure(target, status, response.data, retryAfterMs);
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

	/** The lifetime a read with these options applies: `null` for a read that is not cached. */
	function lifetimeOf(request: TransportRequest): Lifetime | null {
		const perCall = request.options?.cache;
		if (perCall === false) return null;
		const ttlMs = perCall === undefined ? request.ttlMs : perCallTtlMs(perCall);
		if (ttlMs === null) return null;
		return { ttlMs, missTtlMs: perCall === undefined ? Math.min(ttl.notFoundMs, ttlMs) : ttlMs };
	}

	async function storedFresh(request: TransportRequest): Promise<unknown> {
		const target = resolve(request);
		const lifetime = lifetimeOf(request);
		if (lifetime === null || request.options?.refresh === true) return undefined;
		const stored = await cache.peek(target.key).catch(() => null);
		if (stored === null || stored.value === null || stored.value === undefined) return undefined;
		return stored.ageMs < lifetime.ttlMs ? deepFreeze(stored.value) : undefined;
	}

	/**
	 * What a cached read finds before it joins or starts a fetch. A per-call `cache: { ttlMs }`
	 * is this call's lifetime for reading as well: an entry older than it is no answer here,
	 * however long it was stored for, and the read then refreshes. And the cache joins a reader
	 * to whatever is in flight for its key, which may be a `refresh` of an entry that is still
	 * fresh: such an entry answers a reader; only one that asked for the network itself waits
	 * for it.
	 */
	async function lookFirst(
		target: Target,
		request: TransportRequest,
		lifetime: Lifetime,
	): Promise<{ answer: unknown } | { refresh: boolean }> {
		const perCall = request.options?.cache;
		const stored = await cache.peek(target.key).catch(() => null);
		if (stored !== null && stored.ageMs < (stored.value === null ? lifetime.missTtlMs : lifetime.ttlMs)) {
			return { answer: deepFreeze(stored.value) };
		}
		return { refresh: stored !== null && perCall !== undefined };
	}

	/** A reader of a key in flight JOINS that flight, whatever its priority: one key is one
	 *  request. What a more urgent reader brings along is its place in the queue. */
	function joinFlight(key: string, rank: number): Flight {
		let flight = flights.get(key);
		if (flight === undefined) {
			flight = { rank, readers: 0, waiting: new Set() };
			flights.set(key, flight);
		} else if (rank < flight.rank) {
			flight.rank = rank;
			for (const enter of [...flight.waiting]) enter(rank);
		}
		flight.readers++;
		return flight;
	}

	function leaveFlight(key: string, flight: Flight): void {
		flight.readers--;
		if (flight.readers === 0 && flights.get(key) === flight) flights.delete(key);
	}

	/** The time to live an answer is stored with: a miss lives `missTtlMs`; an answer the
	 *  route marks as not worth keeping (`shouldStore`) is returned and not stored (0). */
	function storedFor(
		target: Target,
		request: TransportRequest,
		lifetime: Lifetime,
		value: unknown,
	): number {
		if (value === null) return lifetime.missTtlMs;
		if (request.shouldStore?.(value) === false) {
			logger.debug('apple-music: answer not stored', { path: redactUrl(target.path) });
			return 0;
		}
		return lifetime.ttlMs;
	}

	async function get(request: TransportRequest): Promise<unknown> {
		const target = resolve(request);
		const call = placeOf(request.options);
		const lifetime = lifetimeOf(request);
		if (lifetime === null) return deepFreeze(await execute(target, request, call));

		const explicitRefresh = request.options?.refresh === true;
		// Looked up first only where it may answer: a call's own lifetime, or a key in flight.
		const found =
			!explicitRefresh && (request.options?.cache !== undefined || flights.has(target.key))
				? await lookFirst(target, request, lifetime)
				: { refresh: explicitRefresh };
		if ('answer' in found) return found.answer;
		const { refresh } = found;
		const flight = joinFlight(target.key, call.rank);
		try {
			// Frozen on the way in and on the way out: an injected cache may hand back a copy.
			const value = await wrapWithStaleOnError<unknown>(
				cache,
				target.key,
				lifetime.ttlMs,
				// The flight's rank, not this reader's: whoever's fetcher the cache runs, it
				// fetches for all of them, in the place of the reader that started it.
				async () => deepFreeze(await execute(target, request, call, flight)),
				{
					refresh,
					persist: request.persist,
					ttlFor: (answer) => storedFor(target, request, lifetime, answer),
					// By default a failure always surfaces: an outage must not be papered over
					// with an old answer the caller cannot tell from a fresh one. A refresh the
					// per-call lifetime forced is still a plain read for this rule.
					staleOnError:
						refresh && !explicitRefresh && config.staleOnError === 'reads'
							? 'reads-and-refresh'
							: config.staleOnError,
					maxStaleMs: ttl.maxStaleMs,
					provider: APPLE_MUSIC_PROVIDER,
					kind: request.kind,
					credentialed: true,
					isMiss: isEmptyList,
					onStale: config.onStale,
				},
			);
			return deepFreeze(value);
		} finally {
			leaveFlight(target.key, flight);
		}
	}

	return {
		logger,
		baseUrl: config.baseUrl,
		ttl,
		storefrontOf,
		get,
		keyOf: (request) => resolve(request).key,
		storedFresh,
		batches,
	};
}
