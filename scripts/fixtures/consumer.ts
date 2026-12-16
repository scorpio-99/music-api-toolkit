// A consumer project compiled against the built package by `typecheck-dist.mjs`, with
// `exactOptionalPropertyTypes` on: a value that may be `undefined` (an environment variable, an
// optional setting of the consumer's own) must pass straight into every optional field of a
// configuration and of a call's options. Every module has a section that hands each optional
// field of its factory's configuration and of one read such a value. Never run, only compiled.
// The same file is compiled again against the packed tarball by `check-package.mjs`.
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
import {
	APPLE_MUSIC_DEFAULT_TTL,
	appleMusicArtworkUrl,
	createAppleMusicClient,
	isAppleMusicEmptyRelationship,
	isAppleMusicError,
	isAppleMusicRateLimitError,
	signAppleMusicDeveloperToken,
	type AppleMusicAlbumMethods,
	type AppleMusicClient,
	type AppleMusicTokenRequest,
} from 'music-api-toolkit/apple-music';
import { createIdentityBridge, disambiguateIdentitySameNameWith } from 'music-api-toolkit/identity';
import { createMusicBrainzClient, type MusicBrainzClient } from 'music-api-toolkit/musicbrainz';
import {
	collapseTicketmasterUpsells,
	createTicketmasterClient,
	isTicketmasterQuotaError,
	pickTicketmasterImage,
	ticketmasterGenresConflict,
	type TicketmasterArtistGenreSource,
	type TicketmasterImageSelection,
} from 'music-api-toolkit/ticketmaster';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient, isWikimediaApiError } from 'music-api-toolkit/wikimedia';
import {
	cleanWikipediaBiographyExtract,
	createWikipediaClient,
	measureWikipediaPageviewSpike,
	mergeWikipediaCleanupRules,
	resolveWikipediaPageviewWindow,
	WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
} from 'music-api-toolkit/wikipedia';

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
	musicBrainz: MusicBrainzClient | undefined;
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
	const genres = await client.getGenres('Q1000001', {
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

export async function appleMusic(): Promise<void> {
	const getToken = async (_request: AppleMusicTokenRequest): Promise<string> => 'token';
	const client: AppleMusicClient = createAppleMusicClient({
		getToken,
		tokenFreshness: undefined,
		onUnauthorized: undefined,
		storefront: undefined,
		language: undefined,
		fetch: maybe.fetch,
		cache: maybe.cache,
		logger: maybe.logger,
		ttl: {
			searchMs: maybe.number,
			chartsMs: maybe.number,
			artistMs: maybe.number,
			artistViewsMs: maybe.number,
			artistRelationshipMs: maybe.number,
			albumMs: maybe.number,
			songMs: maybe.number,
			musicVideoMs: maybe.number,
			playlistMs: maybe.number,
			genresMs: maybe.number,
			storefrontsMs: maybe.number,
			notFoundMs: maybe.number,
			maxStaleMs: maybe.number,
		},
		staleOnError: maybe.staleOnError,
		onStale: maybe.onStale,
		concurrency: maybe.number,
		timeoutMs: maybe.number,
		maxQueueMs: maybe.queueBound,
		stallBreaker: maybe.stallBreaker,
		tokenTimeoutMs: maybe.number,
		retry: {
			attempts: maybe.number,
			retryStatuses: undefined,
			baseDelayMs: maybe.number,
			maxDelayMs: maybe.number,
			onLongRetryAfter: undefined,
			jitterMs: maybe.number,
		},
		tokenRefreshMarginMs: maybe.number,
		baseUrl: undefined,
		allowLoopbackHttp: maybe.boolean,
	});
	createAppleMusicClient({ token: 'token', fetch: maybe.fetch });
	const albums: AppleMusicAlbumMethods = client;
	const found = await albums.getAlbums(['1'], {
		storefront: undefined,
		language: undefined,
		priority: maybe.priority,
		refresh: maybe.boolean,
		ticket: createQueueTicket(),
		maxQueueMs: maybe.queueBound,
		chunkSize: maybe.number,
		include: undefined,
		extend: undefined,
	});
	const first = found[0];
	if (first !== undefined)
		appleMusicArtworkUrl(first.attributes.artwork, {
			width: 300,
			height: maybe.number,
			format: undefined,
			crop: undefined,
		});
	const ttlMs: number = APPLE_MUSIC_DEFAULT_TTL.songMs;
	void ttlMs;
	await signAppleMusicDeveloperToken({
		teamId: 'TEAM000001',
		keyId: 'KEY0000001',
		privateKeyPem: 'pem',
		expiresInMs: 3_600_000,
		issuedAtMs: maybe.number,
		origin: undefined,
		subtle: undefined,
	});
}

export function appleMusicGuards(error: unknown): number | undefined {
	if (isAppleMusicRateLimitError(error)) return error.retryAfterMs;
	if (isAppleMusicEmptyRelationship(error)) return error.status;
	if (isAppleMusicError(error)) return error.status;
	return undefined;
}

export async function ticketmaster(): Promise<void> {
	const getArtistGenres: TicketmasterArtistGenreSource | undefined = undefined;
	const images: TicketmasterImageSelection | undefined = undefined;
	const client = createTicketmasterClient({
		apiKey: 'key',
		fetch: maybe.fetch,
		cache: maybe.cache,
		logger: maybe.logger,
		now: undefined,
		baseUrl: undefined,
		allowLoopbackHttp: maybe.boolean,
		locale: undefined,
		segmentId: undefined,
		images,
		timeoutMs: maybe.number,
		maxQueueMs: maybe.queueBound,
		stallBreaker: maybe.stallBreaker,
		coordinateDecimals: maybe.number,
		keywordFallbackPageSize: maybe.number,
		collapseUpsells: maybe.boolean,
		tributePattern: undefined,
		genreRules: { discriminativeMarkers: undefined, aliasGroups: undefined, stopWords: undefined },
		getArtistGenres,
		rateLimit: {
			requestsPerSecond: maybe.number,
			minIntervalMs: maybe.number,
			spikeCooldownMs: maybe.number,
			unknownCooldownMs: maybe.number,
			quotaBlockFallbackMs: maybe.number,
		},
		retry: {
			attempts: maybe.number,
			throttleAttempts: maybe.number,
			baseDelayMs: maybe.number,
			throttleBaseDelayMs: maybe.number,
			maxDelayMs: maybe.number,
		},
		ttl: {
			eventsMs: maybe.number,
			eventMs: maybe.number,
			searchMs: maybe.number,
			emptyArtistEventsMs: maybe.number,
			venuesMs: maybe.number,
			attractionsMs: maybe.number,
			attractionMissMs: maybe.number,
			maxStaleMs: maybe.number,
		},
		staleOnError: maybe.staleOnError,
		onStale: maybe.onStale,
		onQuota: undefined,
		onRateLimit: undefined,
	});
	const list = await client.getEventsForArtist(
		{ name: 'Example', mbid: undefined, attractionId: undefined, genres: undefined },
		{
			priority: maybe.priority,
			refresh: maybe.boolean,
			ticket: createQueueTicket(),
			maxQueueMs: maybe.queueBound,
			retry: { attempts: maybe.number, throttleAttempts: maybe.number, maxDelayMs: maybe.number },
			maxItems: maybe.number,
			includeUndated: maybe.boolean,
			collapseUpsells: maybe.boolean,
			upcomingOnly: maybe.boolean,
			near: undefined,
			countryCode: undefined,
			keywordFallback: maybe.boolean,
		},
	);
	const first = list.events[0];
	if (first !== undefined) {
		first.id satisfies string;
		pickTicketmasterImage(first.images, { minWidth: maybe.number, ratio: undefined, prefer: undefined });
	}
	collapseTicketmasterUpsells(list.events, { upsellPattern: undefined, dropOrphanAddOns: maybe.boolean });
	ticketmasterGenresConflict(['Pop'], ['Rock'], { stopWords: undefined });
}

export function ticketmasterGuards(error: unknown): number | undefined {
	return isTicketmasterQuotaError(error) ? error.resetAtMs : undefined;
}

export async function wikipedia(): Promise<void> {
	const client = createWikipediaClient({
		wikimedia: createWikimediaClient({ userAgent: 'example-app/1.0 (https://example.org/contact)' }),
		cache: maybe.cache,
		logger: maybe.logger,
		languages: undefined,
		biography: {
			maxChars: maybe.number,
			minLength: maybe.number,
			cleanup: { en: mergeWikipediaCleanupRules(WIKIPEDIA_EN_BIOGRAPHY_CLEANUP, undefined) },
		},
		pageviews: { monthPublishLagDays: maybe.number, dayPublishLagDays: maybe.number },
		ttl: {
			biographyMs: maybe.number,
			biographyMissMs: maybe.number,
			pageviewsMonthlyMs: maybe.number,
			pageviewsDailyMs: maybe.number,
			maxStaleMs: maybe.number,
		},
		staleOnError: maybe.staleOnError,
		onStale: maybe.onStale,
	});
	const biography = await client.getBiography(
		{ titles: { en: 'Example' }, languages: undefined },
		{
			priority: maybe.priority,
			refresh: maybe.boolean,
			ticket: createQueueTicket(),
			maxQueueMs: maybe.queueBound,
		},
	);
	biography satisfies { readonly language: string; readonly title: string } | null;
	const total = await client.getPageviewTotal({ titles: { en: 'Example' } }, { priority: maybe.priority });
	total.total satisfies number;
	cleanWikipediaBiographyExtract('<p>x</p>', { rules: undefined, article: undefined });
	measureWikipediaPageviewSpike([], { recentDays: maybe.number, minRatio: maybe.number });
	resolveWikipediaPageviewWindow({ kind: 'days', count: 7 }, 0, { dayPublishLagDays: maybe.number });
}

export async function identity(): Promise<void> {
	const wikimedia = createWikimediaClient({ userAgent: 'example-app/1.0 (https://example.org/contact)' });
	const bridge = createIdentityBridge({
		wikidata: createWikidataClient({ wikimedia }),
		musicBrainz: maybe.musicBrainz,
		cache: maybe.cache,
		logger: maybe.logger,
		languages: undefined,
		homeWikiByCountry: undefined,
		appleStorefronts: undefined,
		ttl: { linksMs: maybe.number, nameMatchMs: maybe.number, maxStaleMs: maybe.number },
		staleOnError: maybe.staleOnError,
		onStale: maybe.onStale,
	});
	const result = await bridge.resolveArtistLinks('1000000001', {
		musicBrainzMode: undefined,
		knownQid: undefined,
		allowNameMatch: maybe.boolean,
		artistName: undefined,
		priority: maybe.priority,
		refresh: maybe.boolean,
		maxQueueMs: maybe.queueBound,
	});
	result.links.qid satisfies string | null;
	const titles = await bridge.getEntityArticleTitles('Q1000001', { priority: maybe.priority });
	titles satisfies { readonly qid: string } | null;
	await bridge.getArticleTitles('1000000001', { knownQid: undefined, refresh: maybe.boolean });
	const prefetched = await bridge.prefetchEntityArticleTitles(['Q1000001'], {
		priority: maybe.priority,
		maxQueueMs: maybe.queueBound,
	});
	prefetched.failed satisfies readonly string[];
	const sorted = await disambiguateIdentitySameNameWith([{ name: 'A' }], async () => null, {
		dropUnresolved: undefined,
	});
	sorted satisfies readonly { name: string }[];
}
