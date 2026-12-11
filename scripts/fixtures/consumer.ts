// A consumer project compiled against the built package by `typecheck-dist.mjs`, with
// `exactOptionalPropertyTypes` on: a value that may be `undefined` (an environment variable, an
// optional setting of the consumer's own) must pass straight into every optional field of a
// configuration and of a call's options. Every module has a section that hands each optional
// field of its factory's configuration and of one read such a value. Never run, only compiled.
import {
	ConfigError,
	createMemoryCache,
	createQueueTicket,
	createUserAgent,
	isHttpError,
	isMusicApiError,
	type Cache,
	type FetchLike,
	type Logger,
	type RequestPriority,
	type StaleAnswerEvent,
	type StaleOnError,
	type StallBreakerOptions,
	type ThrottleOptions,
} from 'music-api-toolkit';
import {
	backoffDelay,
	createRateLimiter,
	createSemaphore,
	createThrottle,
	type CacheWrapOptions,
	type StaleOnErrorWrapOptions,
} from 'music-api-toolkit/core';
import { createMusicBrainzClient } from 'music-api-toolkit/musicbrainz';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient, isWikimediaApiError } from 'music-api-toolkit/wikimedia';

/** What a consumer reads from its environment or its own settings: present or not. */
declare const maybe: {
	number: number | undefined;
	boolean: boolean | undefined;
	queueBound: number | false | undefined;
	fetch: FetchLike | undefined;
	logger: Logger | undefined;
	cache: Cache | false | undefined;
	priority: RequestPriority | undefined;
	staleOnError: StaleOnError | undefined;
	stallBreaker: StallBreakerOptions | false | undefined;
	throttle: ThrottleOptions | undefined;
	onStale: ((event: StaleAnswerEvent) => unknown) | undefined;
	random: (() => number) | undefined;
};

export async function core(): Promise<void> {
	const cache = createMemoryCache({
		maxEntries: maybe.number,
		maxBytes: maybe.number,
		maxStaleMs: maybe.number,
	});
	const wrap: CacheWrapOptions<string> = {
		refresh: maybe.boolean,
		persist: maybe.boolean,
		quotaBound: maybe.boolean,
	};
	await cache.wrap('k', 1_000, async () => 'v', wrap);
	const peeked = await cache.peek('k');
	if (peeked !== null) peeked.value satisfies unknown;
	const stale: Partial<StaleOnErrorWrapOptions<string>> = {
		credentialed: maybe.boolean,
		onStale: maybe.onStale,
	};
	void stale;
	createSemaphore(1, { agingMs: maybe.queueBound });
	createRateLimiter({
		maxPerWindow: maybe.number,
		windowMs: maybe.number,
		minIntervalMs: maybe.number,
		marginMs: maybe.number,
	});
	createThrottle(maybe.throttle);
	createThrottle({
		baseDelayMs: maybe.number,
		maxDelayMs: maybe.number,
		maxPauseMs: maybe.number,
		maxWaitMs: maybe.number,
	});
	backoffDelay(0, {
		baseDelayMs: maybe.number,
		maxDelayMs: maybe.number,
		jitterMs: maybe.number,
		random: maybe.random,
		retryAfterMs: maybe.number,
	});
	createUserAgent({ name: 'example-app', version: '1.0', contact: 'https://example.org' });
}

export function guards(error: unknown): string {
	if (isHttpError(error, 404)) return String(error.status);
	if (isWikimediaApiError(error)) return error.code;
	if (error instanceof ConfigError || isMusicApiError(error)) return error.message;
	return '';
}

export async function wikimedia(): Promise<void> {
	const client = createWikimediaClient({
		userAgent: 'example-app/1.0 (https://example.org/contact)',
		fetch: maybe.fetch,
		logger: maybe.logger,
		timeoutMs: maybe.number,
		maxQueueMs: maybe.queueBound,
		stallBreaker: maybe.stallBreaker,
		throttle: maybe.throttle,
		limits: {
			actionConcurrency: maybe.number,
			restConcurrency: maybe.number,
			metricsConcurrency: maybe.number,
			minIntervalMs: maybe.number,
			requestsPerSecond: maybe.queueBound,
			requestsPerMinute: maybe.queueBound,
			maxConcurrent: maybe.queueBound,
		},
		slowRequest: { thresholdMs: maybe.number, pauseMs: maybe.number },
	});
	const answer = await client.getJson('https://en.wikipedia.org/api/rest_v1/page/summary/Example', {
		priority: maybe.priority,
		timeoutMs: maybe.number,
		ticket: createQueueTicket(),
		maxQueueMs: maybe.queueBound,
	});
	answer satisfies unknown;
}

export async function wikidata(): Promise<void> {
	const client = createWikidataClient({
		wikimedia: createWikimediaClient({ userAgent: 'example-app/1.0 (https://example.org/contact)' }),
		cache: maybe.cache,
		logger: maybe.logger,
		ttl: { readsMs: maybe.number, maxStaleMs: maybe.number },
		staleOnError: maybe.staleOnError,
		onStale: maybe.onStale,
	});
	const genres = await client.getGenres('Q42', {
		languages: ['en'],
		limit: maybe.number,
		priority: maybe.priority,
		refresh: maybe.boolean,
		staleOnError: maybe.staleOnError,
		maxQueueMs: maybe.queueBound,
	});
	genres satisfies readonly { readonly qid: string; readonly label: string }[];
}

export async function musicBrainz(): Promise<void> {
	const client = createMusicBrainzClient({
		userAgent: { name: 'example-app', version: '1.0', contact: 'dev@example.org' },
		fetch: maybe.fetch,
		logger: maybe.logger,
		minIntervalMs: maybe.number,
		timeoutMs: maybe.number,
		maxQueueMs: maybe.queueBound,
		stallBreaker: maybe.stallBreaker,
		throttle: { maxPauseMs: maybe.number, maxWaitMs: maybe.number },
	});
	await client.findArtistIdsByUrls(['https://example.org/artist'], {
		priority: maybe.priority,
		timeoutMs: maybe.number,
		maxQueueMs: maybe.queueBound,
	});
}
