import {
	ConfigError,
	DEFAULT_MEMORY_CACHE_MAX_BYTES,
	DEFAULT_THROTTLE_MAX_DELAY_MS,
	DEFAULT_THROTTLE_MAX_PAUSE_MS,
	assertBaseUrl,
	createSemaphore,
	createStallBreaker,
	createThrottle,
	resolveCache,
	resolveFetch,
	resolveStaleOnError,
	silentLogger,
	type Throttle,
} from '../core/internal';
import { createAlbumMethods, type AlbumMethods } from './albums';
import { createArtistMethods, type ArtistMethods } from './artists';
import { createChartsMethods, type ChartsMethods } from './charts';
import { APPLE_MUSIC_PROVIDER } from './errors';
import { createGenreMethods, type GenreMethods } from './genres';
import { createMusicVideoMethods, type MusicVideoMethods } from './music-videos';
import {
	APPLE_MUSIC_DEFAULT_RETRY,
	APPLE_MUSIC_DEFAULT_TTL,
	type AppleMusicClientConfig,
	type AppleMusicRawRequestOptions,
	type AppleMusicRetryPolicy,
	type AppleMusicTtlConfig,
} from './options';
import { parseCatalogHref, withoutOwnOrigin } from './paging';
import { createPlaylistMethods, type PlaylistMethods } from './playlists';
import { createPreviewMethods, type PreviewMethods } from './previews';
import { createSearchMethods, type SearchMethods } from './search';
import { createSecretScrubber } from './secrets';
import { createSongMethods, type SongMethods } from './songs';
import { createStorefrontMethods, type StorefrontMethods } from './storefronts';
import { createTokenState } from './token-state';
import { assertLanguage, assertStorefront, createTransport, isQueueBound } from './transport';

const DEFAULT_BASE_URL = 'https://api.music.apple.com';
const DEFAULT_STOREFRONT = 'us';
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TOKEN_REFRESH_MARGIN_MS = 300_000;

/**
 * A typed client for the Apple Music CATALOG, authorised by a developer token alone: no
 * Music User Token, no library, no playback. Failures throw (core's error classes and
 * `AppleMusicError`); `null` and an empty list are answers, never a swallowed error.
 *
 * Every result is deep-frozen (core's `deepFreeze` rule): callers that read the same entry
 * share one object, so a caller that wants to change a result copies it first; writing to it
 * throws in strict-mode code. URLs in a result (`attributes.url`, artwork templates, preview
 * URLs) are Apple's text, passed through: check the scheme before putting one into a link.
 *
 * The 404 rule of the typed methods. A method that reads ONE resource by id (`getAlbum`,
 * `getSong`, `getArtist`, `getPlaylist`, `getMusicVideo`, `getStorefront`) resolves `null` for
 * HTTP 404, whatever its error code: the id is not in this storefront, which is a fact about
 * the catalog and not a failed request. The `null` is remembered for `ttl.notFoundMs`. A
 * relationship, view or track method resolves an empty page for a 404 and marks it
 * `missing: true` unless the 404 carries code 40403 (the list exists and is empty). Every
 * other status throws, and so does every 404 of `request` and of the list-by-ids, search and
 * chart routes. A caller that needs "unknown id" as an error checks for `null`.
 */
export interface AppleMusicClient
	extends
		SearchMethods,
		ChartsMethods,
		AlbumMethods,
		ArtistMethods,
		SongMethods,
		PlaylistMethods,
		MusicVideoMethods,
		GenreMethods,
		StorefrontMethods,
		PreviewMethods {
	/**
	 * Any GET through the same pipeline (token, queue, retries, 401 renewal, errors). `path` is
	 * what follows the storefront (`'/albums/123'`), a `next` href exactly as Apple returned
	 * it, or a route outside the catalog written from the API root (`'/v1/storefronts'`): a
	 * path that starts with `/v1/` is never appended to the storefront. An absolute URL is
	 * accepted only when it starts with the client's `baseUrl`; any other one, and a path with
	 * a `.` or `..` segment, throws `TypeError` before a request.
	 *
	 * Resolves with the parsed document untouched; every non-ok answer throws, a 404 included
	 * (see `isAppleMusicEmptyRelationship`). Not cached unless `cache: { ttlMs }` is passed, and then
	 * under an entry of its own: it never reads what a typed method stored for the same route
	 * (a remembered miss, an empty page standing in for a 404), and the typed methods do not
	 * read its entries.
	 */
	request<T = unknown>(path: string, options?: AppleMusicRawRequestOptions): Promise<T>;
}

/**
 * `value` with the containers a method built for this call frozen as well, so that a result is
 * deep-frozen whole (core's `deepFreeze` rule) and not only in the parts it shares with the
 * cache. A frozen object is taken as frozen throughout and not walked: what the transport hands
 * out was frozen children first, so a frozen node has no open child, and the walk costs only
 * the containers of this call.
 */
function freezeResult<T>(value: T): T {
	if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
	for (const key of Object.keys(value)) freezeResult((value as Record<string, unknown>)[key]);
	return Object.freeze(value);
}

/** `methods` with every result frozen by `freezeResult` before a caller sees it. */
function withFrozenResults<M extends object>(methods: M): M {
	const wrapped: Record<string, unknown> = {};
	for (const [name, method] of Object.entries(methods)) {
		const call = method as (...args: unknown[]) => Promise<unknown>;
		wrapped[name] = (...args: unknown[]) => call(...args).then(freezeResult);
	}
	return wrapped as M;
}

function configError(message: string): ConfigError {
	return new ConfigError(message, { provider: APPLE_MUSIC_PROVIDER });
}

/** Runs a check that is shared with the per-call options, where it throws `TypeError`: for a
 *  value of the configuration the same finding is a `ConfigError`. */
function asConfig(check: () => void): void {
	try {
		check();
	} catch (error) {
		if (error instanceof TypeError) throw configError(error.message);
		throw error;
	}
}

function positiveInteger(name: string, value: number): number {
	if (!Number.isInteger(value) || value < 1) {
		throw configError(`apple-music: \`${name}\` must be an integer >= 1, got ${String(value)}.`);
	}
	return value;
}

function nonNegative(name: string, value: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw configError(`apple-music: \`${name}\` must be a number >= 0, got ${String(value)}.`);
	}
	return value;
}

/** A deadline of 0 is not "none": against a real `fetch` it fails every request at once. */
function positive(name: string, value: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
		throw configError(`apple-music: \`${name}\` must be a number > 0, got ${String(value)}.`);
	}
	return value;
}

/** Every field of `AppleMusicClientConfig`; `MissingConfigField` below fails to compile when
 *  a field is added to the type and not here, where it would be refused at run time. */
const CONFIG_FIELDS = [
	'token',
	'getToken',
	'onUnauthorized',
	'storefront',
	'language',
	'fetch',
	'cache',
	'logger',
	'ttl',
	'concurrency',
	'timeoutMs',
	'tokenTimeoutMs',
	'retry',
	'tokenRefreshMarginMs',
	'tokenFreshness',
	'staleOnError',
	'onStale',
	'baseUrl',
	'allowLoopbackHttp',
	'maxQueueMs',
	'stallBreaker',
] as const satisfies readonly (keyof AppleMusicClientConfig)[];

type MissingConfigField = Exclude<keyof AppleMusicClientConfig, (typeof CONFIG_FIELDS)[number]>;
const everyConfigFieldListed: [MissingConfigField] extends [never] ? true : MissingConfigField = true;
void everyConfigFieldListed;

/** An option under a name the client does not read is a mistake the caller cannot see: the
 *  default would apply without a word. */
function assertKnownFields(where: string, value: object, known: readonly string[]): void {
	for (const field of Object.keys(value)) {
		if (!known.includes(field)) {
			throw configError(
				`apple-music: unknown option \`${where}${field}\`; the options are ${known.join(', ')}.`,
			);
		}
	}
}

/** `value` when it is an object, `undefined` when it is left out; anything else is refused. */
function optionalObject<T extends object>(
	name: string,
	value: T | undefined,
	known: readonly string[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw configError(`apple-music: \`${name}\` must be an object.`);
	}
	assertKnownFields(`${name}.`, value, known);
	return value;
}

function resolveRetry(given: Partial<AppleMusicRetryPolicy> | undefined): AppleMusicRetryPolicy {
	const retry = optionalObject('retry', given, Object.keys(APPLE_MUSIC_DEFAULT_RETRY));
	const policy = { ...APPLE_MUSIC_DEFAULT_RETRY, ...retry };
	positiveInteger('retry.attempts', policy.attempts);
	nonNegative('retry.baseDelayMs', policy.baseDelayMs);
	nonNegative('retry.maxDelayMs', policy.maxDelayMs);
	nonNegative('retry.jitterMs', policy.jitterMs);
	if (
		!Array.isArray(policy.retryStatuses) ||
		!policy.retryStatuses.every((status) => Number.isInteger(status) && status >= 100 && status <= 599)
	) {
		// A status given as the string '429' would never match and silently never be retried.
		throw configError(
			'apple-music: `retry.retryStatuses` must be an array of HTTP status codes (integers 100-599).',
		);
	}
	if (policy.onLongRetryAfter !== 'fail' && policy.onLongRetryAfter !== 'clamp') {
		throw configError(
			`apple-music: \`retry.onLongRetryAfter\` must be 'fail' or 'clamp', got ${String(policy.onLongRetryAfter)}.`,
		);
	}
	return policy;
}

function resolveTtl(given: Partial<AppleMusicTtlConfig> | undefined): AppleMusicTtlConfig {
	const ttl = optionalObject('ttl', given, Object.keys(APPLE_MUSIC_DEFAULT_TTL));
	const resolved = { ...APPLE_MUSIC_DEFAULT_TTL, ...ttl };
	for (const [name, value] of Object.entries(resolved)) nonNegative(`ttl.${name}`, value);
	return resolved;
}

/** The client's one pause after a throttle answer (see `AppleMusicRetryPolicy`): a request
 *  waits out up to `maxDelayMs` of it. Under `'fail'` an unnamed pause doubles past that, so a
 *  server that keeps declining turns the queue into refusals instead of a request per waiter;
 *  under `'clamp'` every pause is cut to it. */
function createClientThrottle(retry: AppleMusicRetryPolicy): Throttle {
	const clamp = retry.onLongRetryAfter === 'clamp';
	return createThrottle(
		{
			baseDelayMs: retry.baseDelayMs,
			maxDelayMs: clamp ? retry.maxDelayMs : DEFAULT_THROTTLE_MAX_DELAY_MS,
			// A positive bound: at 0 a throttle answer would start no pause at all.
			maxPauseMs: clamp ? Math.max(retry.maxDelayMs, 1) : DEFAULT_THROTTLE_MAX_PAUSE_MS,
			maxWaitMs: retry.maxDelayMs,
		},
		{ provider: APPLE_MUSIC_PROVIDER },
	);
}

/**
 * Creates a client. Every piece of state — the token memo, the request queue, the requests in
 * flight, the default cache — belongs to the returned object: two clients share nothing.
 * Create one per token.
 *
 * Throws `ConfigError` synchronously for an invalid configuration. (An invalid argument of a
 * method call is a `TypeError` or `RangeError` instead.) The library ships no token and reads
 * no environment: pass `token` or `getToken`.
 */
export function createAppleMusicClient(config: AppleMusicClientConfig): AppleMusicClient {
	if (typeof config !== 'object' || config === null) {
		throw configError('apple-music: a configuration object is required.');
	}
	assertKnownFields('', config, CONFIG_FIELDS);
	const hasToken = config.token !== undefined;
	const hasSupplier = config.getToken !== undefined;
	if (hasToken === hasSupplier) {
		throw configError('apple-music: pass exactly one of `token` and `getToken`.');
	}
	if (hasToken && (typeof config.token !== 'string' || config.token.trim() === '')) {
		throw configError('apple-music: `token` must be a non-empty string.');
	}
	if (hasSupplier && typeof config.getToken !== 'function') {
		throw configError('apple-music: `getToken` must be a function.');
	}

	const storefront = config.storefront ?? DEFAULT_STOREFRONT;
	asConfig(() => assertStorefront(storefront));
	if (config.language !== undefined) asConfig(() => assertLanguage(config.language));
	const concurrency = positiveInteger('concurrency', config.concurrency ?? DEFAULT_CONCURRENCY);
	const timeoutMs = positive('timeoutMs', config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	const tokenTimeoutMs = positive('tokenTimeoutMs', config.tokenTimeoutMs ?? timeoutMs);
	const refreshMarginMs = nonNegative(
		'tokenRefreshMarginMs',
		config.tokenRefreshMarginMs ?? DEFAULT_TOKEN_REFRESH_MARGIN_MS,
	);
	if (config.allowLoopbackHttp !== undefined && typeof config.allowLoopbackHttp !== 'boolean') {
		throw configError('apple-music: `allowLoopbackHttp` must be a boolean.');
	}
	// The developer token follows this URL: https only, and nothing that could send it to
	// another host than the one written.
	const baseUrl = assertBaseUrl(config.baseUrl ?? DEFAULT_BASE_URL, {
		provider: APPLE_MUSIC_PROVIDER,
		allowLoopbackHttp: config.allowLoopbackHttp === true,
	});
	if (config.onUnauthorized !== undefined && typeof config.onUnauthorized !== 'function') {
		throw configError('apple-music: `onUnauthorized` must be a function.');
	}
	const { onStale } = config;
	if (onStale !== undefined && typeof onStale !== 'function') {
		throw configError('apple-music: `onStale` must be a function.');
	}
	const freshness = config.tokenFreshness ?? 'expiry';
	if (freshness !== 'expiry' && freshness !== 'supplier') {
		throw configError(
			`apple-music: \`tokenFreshness\` must be 'expiry' or 'supplier', got ${String(freshness)}.`,
		);
	}
	if (freshness === 'supplier' && !hasSupplier) {
		throw configError(
			"apple-music: `tokenFreshness: 'supplier'` needs `getToken`: a static `token` has no supplier to ask.",
		);
	}
	if (config.maxQueueMs === null) {
		throw configError('apple-music: `maxQueueMs` must not be null; leave it out for the default.');
	}
	const maxQueueMs = config.maxQueueMs ?? false;
	if (!isQueueBound(maxQueueMs)) {
		throw configError(
			`apple-music: \`maxQueueMs\` must be a positive number or false, got ${String(maxQueueMs)}.`,
		);
	}
	if (config.stallBreaker === null) {
		throw configError('apple-music: `stallBreaker` must not be null; leave it out for the default.');
	}
	const breaker = createStallBreaker(config.stallBreaker, {
		provider: APPLE_MUSIC_PROVIDER,
		// `baseUrl` is `scheme://host[:port][/path]` by now.
		subject: baseUrl.slice(baseUrl.indexOf('//') + 2).split('/')[0] || baseUrl,
	});
	const retry = resolveRetry(config.retry);
	const ttl = resolveTtl(config.ttl);
	const staleOnError = resolveStaleOnError(config.staleOnError, 'never', APPLE_MUSIC_PROVIDER);
	const secrets = createSecretScrubber();
	// The one logger of the client: it cannot fail a request and prints no token.
	const logger = secrets.logger(config.logger ?? silentLogger);

	const transport = createTransport({
		fetch: resolveFetch(config.fetch),
		// The default cache keeps nothing longer than a read can use it: past its time to live
		// an entry only answers a failed read, and only up to `ttl.maxStaleMs`.
		cache: resolveCache(config.cache, APPLE_MUSIC_PROVIDER, {
			maxStaleMs: ttl.maxStaleMs,
			maxBytes: DEFAULT_MEMORY_CACHE_MAX_BYTES,
		}),
		logger,
		semaphore: createSemaphore(concurrency),
		tokens: createTokenState({
			token: config.token,
			getToken: config.getToken,
			onUnauthorized: config.onUnauthorized,
			refreshMarginMs,
			freshness,
			timeoutMs: tokenTimeoutMs,
			logger,
			secrets,
		}),
		secrets,
		baseUrl,
		storefront,
		language: config.language,
		timeoutMs,
		retry,
		ttl,
		staleOnError,
		onStale,
		throttle: createClientThrottle(retry),
		breaker,
		maxQueueMs,
	});

	async function request<T = unknown>(path: string, options?: AppleMusicRawRequestOptions): Promise<T> {
		const own = typeof path === 'string' ? withoutOwnOrigin(path, transport.baseUrl) : path;
		if (own === null) {
			// Never sent anywhere but `baseUrl`, and never silently re-pointed there either.
			throw new TypeError(
				`apple-music: an absolute URL for \`request\` must start with the client's baseUrl ${transport.baseUrl}.`,
			);
		}
		const href = parseCatalogHref(own, transport.storefrontOf(options));
		const envelope = await transport.get({
			root: href.root,
			path: href.path,
			// What the caller names wins over what the path carries.
			query: { ...href.query, ...options?.query },
			options,
			ttlMs: null,
			raw: true,
		});
		return envelope as T;
	}

	return withFrozenResults({
		...createSearchMethods(transport),
		...createChartsMethods(transport),
		...createAlbumMethods(transport),
		...createArtistMethods(transport),
		...createSongMethods(transport),
		...createPlaylistMethods(transport),
		...createMusicVideoMethods(transport),
		...createGenreMethods(transport),
		...createStorefrontMethods(transport),
		...createPreviewMethods(transport),
		request,
	});
}
