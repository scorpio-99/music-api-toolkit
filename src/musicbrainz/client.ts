import {
	ConfigError,
	RateLimitError,
	assertUserAgent,
	createQueueDeadline,
	createRateLimiter,
	createSemaphore,
	createStallBreaker,
	createThrottle,
	createUserAgent,
	isQueueTicket,
	requestJson,
	resolveFetch,
	safeLogger,
	toHttpError,
	type JsonResponse,
	type QueueDeadline,
	type QueueTicket,
	type UserAgentParts,
} from '../core/index';
import { isMusicBrainzId, parseArtistUrlRelations, parseUrlLookup } from './parse';
import type {
	MusicBrainzArtistUrlRelation,
	MusicBrainzClient,
	MusicBrainzClientConfig,
	MusicBrainzReadOptions,
	MusicBrainzRequestPriority,
} from './types';

const PROVIDER = 'musicbrainz';
const API_ROOT = 'https://musicbrainz.org/ws/2';
/** The service's rule is one request a second; the margin is for the path to the server,
 *  where two requests sent a second apart can arrive closer together. */
const DEFAULT_MIN_INTERVAL_MS = 1_100;
const MIN_INTERVAL_FLOOR_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 6_000;
const DEFAULT_MAX_COOLDOWN_WAIT_MS = 10_000;
/** The longest pause one declined request can start, whatever its `Retry-After` says: a
 *  mistaken or hostile header must not close the client for the life of the process. */
const MAX_COOLDOWN_MS = 300_000;
/** Assumed from MusicBrainz documentation of batched lookups, not verified against the
 *  service: the most `resource` parameters one URL lookup takes. */
const MAX_URLS_PER_LOOKUP = 100;

const CONFIG_FIELDS = [
	'userAgent',
	'fetch',
	'logger',
	'minIntervalMs',
	'timeoutMs',
	'maxCooldownWaitMs',
	'maxQueueMs',
	'stallBreaker',
];

const RANK_BY_PRIORITY: ReadonlyMap<unknown, number> = new Map<MusicBrainzRequestPriority, number>([
	['high', 0],
	['normal', 1],
	['low', 2],
]);

function resolveUserAgent(userAgent: string | UserAgentParts): string {
	if (typeof userAgent === 'object' && userAgent !== null) return createUserAgent(userAgent, PROVIDER);
	return assertUserAgent(userAgent, PROVIDER);
}

function configError(message: string): ConfigError {
	return new ConfigError(`${PROVIDER}: ${message}`, { provider: PROVIDER });
}

function isPositive(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** A queue bound: a positive number, or `false` for none. */
function isQueueBound(value: unknown): value is number | false {
	return value === false || (typeof value === 'number' && value > 0 && !Number.isNaN(value));
}

/** What one lookup carries to the queue and the wire. */
interface MusicBrainzRead {
	rank: number;
	timeoutMs: number;
	ticket: QueueTicket | undefined;
	maxQueueMs: number | false;
}

/**
 * The lookups an identity bridge needs, and nothing else: there is no generic request, no
 * search, and no way to ask for tags, ratings, annotations or genres — this library reads
 * artist MBIDs and URL relations, which are part of the CC0 core data, and exposes nothing of
 * the supplementary data (CC BY-NC-SA 3.0).
 */
export function createMusicBrainzClient(config: MusicBrainzClientConfig): MusicBrainzClient {
	if (typeof config !== 'object' || config === null) {
		throw configError('the configuration must be an object with a `userAgent`.');
	}
	// An option under a name the client does not read would be ignored without a word.
	for (const field of Object.keys(config)) {
		if (!CONFIG_FIELDS.includes(field)) {
			throw configError(`unknown option \`${field}\`; the options are ${CONFIG_FIELDS.join(', ')}.`);
		}
	}
	const userAgent = resolveUserAgent(config.userAgent);
	const fetch = resolveFetch(config.fetch, PROVIDER);
	// Below, `null` is not "left out": only a missing value takes the default.
	const logger = safeLogger(config.logger);
	const minIntervalMs = config.minIntervalMs === undefined ? DEFAULT_MIN_INTERVAL_MS : config.minIntervalMs;
	if (
		typeof minIntervalMs !== 'number' ||
		!Number.isFinite(minIntervalMs) ||
		minIntervalMs < MIN_INTERVAL_FLOOR_MS
	) {
		throw configError(
			`\`minIntervalMs\` must be at least ${MIN_INTERVAL_FLOOR_MS}, got ${String(minIntervalMs)}: MusicBrainz allows one request a second.`,
		);
	}
	const defaultTimeoutMs = config.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : config.timeoutMs;
	if (!isPositive(defaultTimeoutMs)) {
		throw configError(`\`timeoutMs\` must be a positive number, got ${String(defaultTimeoutMs)}.`);
	}
	const maxCooldownWaitMs =
		config.maxCooldownWaitMs === undefined ? DEFAULT_MAX_COOLDOWN_WAIT_MS : config.maxCooldownWaitMs;
	if (
		typeof maxCooldownWaitMs !== 'number' ||
		!Number.isFinite(maxCooldownWaitMs) ||
		maxCooldownWaitMs < 0
	) {
		throw configError(
			`\`maxCooldownWaitMs\` must be a non-negative number, got ${String(maxCooldownWaitMs)}.`,
		);
	}
	if (config.maxQueueMs === null)
		throw configError('`maxQueueMs` must not be null; leave it out for the default.');
	const defaultMaxQueueMs = config.maxQueueMs === undefined ? false : config.maxQueueMs;
	if (!isQueueBound(defaultMaxQueueMs)) {
		throw configError(
			`\`maxQueueMs\` must be a positive number or false, got ${String(defaultMaxQueueMs)}.`,
		);
	}
	if (config.stallBreaker === null) {
		throw configError('`stallBreaker` must not be null; leave it out for the default.');
	}
	const breaker = createStallBreaker(config.stallBreaker, {
		provider: PROVIDER,
		subject: 'musicbrainz.org',
	});

	// ONE queue hands out the turns. Callers that each read the time of the last call and
	// sleep on their own all compute the same wait and fire together, and the service then
	// declines the whole burst. Serial on top of the spacing: a stalled request is not
	// joined by a second connection to the same stalled host. The queue is the semaphore's:
	// a caller's priority decides who gets the freed slot, and the one holder then waits out
	// the spacing alone.
	const serial = createSemaphore(1);
	const pacer = createRateLimiter({ minSpacingMs: minIntervalMs });
	// The service names its pause in `Retry-After`; without one the next request simply waits
	// for its spacing, as before the declined one.
	const throttle = createThrottle(
		{ baseDelayMs: 0, maxDelayMs: 0, maxPauseMs: MAX_COOLDOWN_MS, maxWaitMs: maxCooldownWaitMs },
		{ provider: PROVIDER },
	);
	throttle.govern(pacer);
	const headers: Record<string, string> = { 'User-Agent': userAgent, Accept: 'application/json' };
	/** Requests in flight by URL: identical concurrent lookups share one request. */
	const flights = new Map<string, Promise<JsonResponse>>();

	let cooldownStatus = 503;

	function refuser(url: string): (remainingMs: number) => RateLimitError {
		return (remainingMs) =>
			new RateLimitError(`${PROVIDER}: paused after a declined request, request not sent`, {
				provider: PROVIDER,
				// No response exists; the status is the one that started the pause.
				status: cooldownStatus,
				url,
				retryAfterMs: Math.ceil(remainingMs),
			});
	}

	/** The rank and the budgets of one call. Call arguments: a wrong one is a `TypeError` or a
	 *  `RangeError`, thrown before anything is queued. */
	function readOptions(options: MusicBrainzReadOptions | undefined): MusicBrainzRead {
		if (options === undefined) {
			return { rank: 1, timeoutMs: defaultTimeoutMs, ticket: undefined, maxQueueMs: defaultMaxQueueMs };
		}
		if (typeof options !== 'object' || options === null) {
			throw new TypeError(`${PROVIDER}: the options of a lookup must be an object.`);
		}
		// `null` is not "left out": only a missing value takes the default.
		const rank = options.priority === undefined ? 1 : RANK_BY_PRIORITY.get(options.priority);
		if (rank === undefined) {
			throw new TypeError(`${PROVIDER}: \`priority\` must be "high", "normal" or "low".`);
		}
		const timeoutMs = options.timeoutMs === undefined ? defaultTimeoutMs : options.timeoutMs;
		if (!isPositive(timeoutMs)) {
			throw new RangeError(
				`${PROVIDER}: \`timeoutMs\` must be a positive number, got ${String(timeoutMs)}.`,
			);
		}
		const ticket = options.ticket;
		if (ticket !== undefined && !isQueueTicket(ticket)) {
			throw new TypeError(`${PROVIDER}: \`ticket\` must be a ticket from \`createQueueTicket\`.`);
		}
		const maxQueueMs = options.maxQueueMs === undefined ? defaultMaxQueueMs : options.maxQueueMs;
		if (!isQueueBound(maxQueueMs)) {
			throw new RangeError(
				`${PROVIDER}: \`maxQueueMs\` must be a positive number or false, got ${String(maxQueueMs)}.`,
			);
		}
		return { rank, timeoutMs, ticket, maxQueueMs };
	}

	/** The one attempt, once the turn has come. */
	async function send(url: string, timeoutMs: number): Promise<JsonResponse> {
		const response = await requestJson(fetch, { provider: PROVIDER, url, headers, timeoutMs });
		if (response.ok || response.status === 404) {
			throttle.answered();
			return response;
		}
		const error = toHttpError({ provider: PROVIDER, url }, response);
		// 503 is how the service declines a client that is too fast; 429 says the same.
		if (response.status !== 503 && response.status !== 429) {
			throttle.answered();
			throw error;
		}
		if (error.retryAfterMs !== undefined) {
			// Never sent earlier than the service asked: a longer figure than a caller should
			// wait for closes the client for that time (up to the bound) instead of being cut
			// to a wait after which the next request would be declined again.
			const pauseMs = throttle.throttled(error.retryAfterMs);
			cooldownStatus = response.status;
			logger.warn(`${PROVIDER}: declined by musicbrainz.org, turns paused`, {
				host: 'musicbrainz.org',
				status: response.status,
				pauseMs,
			});
		}
		throw new RateLimitError(`${PROVIDER}: HTTP ${response.status} from ${error.url}`, {
			provider: PROVIDER,
			status: response.status,
			url,
			retryAfterMs: error.retryAfterMs,
		});
	}

	/** One paced attempt. A retry here would make every turn behind it wait on a host that
	 *  just failed to answer. A failed turn leaves the queue intact. */
	function paced(url: string, read: MusicBrainzRead): Promise<JsonResponse> {
		const refuse = refuser(url);
		// Checked before queueing as well: a caller must not wait for the request in flight
		// only to be refused when its turn comes.
		try {
			breaker.check();
			throttle.admit(refuse);
		} catch (error) {
			return Promise.reject(error);
		}
		// Started when the lookup is asked for: every wait on the way to the wire counts.
		const deadline: QueueDeadline | undefined =
			read.maxQueueMs === false
				? undefined
				: createQueueDeadline(read.maxQueueMs, { provider: PROVIDER, subject: 'lookup' });
		const place = { priority: read.rank, ticket: read.ticket, deadline };
		return serial.run(async () => {
			breaker.check();
			// A pause the service asked for is waited out in the pacer, which it pauses, or
			// refused there when it is longer than a caller should wait.
			await throttle.turn(pacer, refuse, place);
			breaker.check();
			return breaker.observe(() => send(url, read.timeoutMs));
		}, place);
	}

	/** `paced`, joined by identical lookups while it is in flight: the service allows one
	 *  request a second, and a second identical one would only buy the same answer a second
	 *  later. A lookup that joins shares the request already queued or sent, with its
	 *  options. */
	function request(url: string, read: MusicBrainzRead): Promise<JsonResponse> {
		const running = flights.get(url);
		if (running !== undefined) return running;
		const flight = paced(url, read);
		flights.set(url, flight);
		function forget(): void {
			if (flights.get(url) === flight) flights.delete(url);
		}
		flight.then(forget, forget);
		return flight;
	}

	async function findArtistIdsByUrls(
		urls: readonly string[],
		options?: MusicBrainzReadOptions,
	): Promise<string[]> {
		if (!Array.isArray(urls) || urls.some((url) => typeof url !== 'string' || url === '')) {
			throw new TypeError(`${PROVIDER}: \`urls\` must be an array of non-empty strings.`);
		}
		if (urls.length > MAX_URLS_PER_LOOKUP) {
			throw new RangeError(
				`${PROVIDER}: at most ${MAX_URLS_PER_LOOKUP} URLs per lookup, got ${urls.length}.`,
			);
		}
		const read = readOptions(options);
		const asked = [...new Set(urls as readonly string[])];
		if (asked.length === 0) return [];
		const resources = asked.map((url) => `resource=${encodeURIComponent(url)}`).join('&');
		const response = await request(`${API_ROOT}/url?${resources}&inc=artist-rels&fmt=json`, read);
		// 404: none of the URLs is stored.
		if (!response.ok) return [];
		return parseUrlLookup(response.data, asked);
	}

	async function getArtistUrlRelations(
		mbid: string,
		options?: MusicBrainzReadOptions,
	): Promise<MusicBrainzArtistUrlRelation[] | null> {
		if (!isMusicBrainzId(mbid)) {
			throw new TypeError(`${PROVIDER}: \`mbid\` must be a MusicBrainz id (a UUID).`);
		}
		const read = readOptions(options);
		const response = await request(
			`${API_ROOT}/artist/${mbid.toLowerCase()}?inc=url-rels&fmt=json`,
			read,
		);
		if (!response.ok) return null;
		return parseArtistUrlRelations(response.data);
	}

	return { findArtistIdsByUrls, getArtistUrlRelations };
}
