import {
	DEFAULT_MEMORY_CACHE_MAX_BYTES,
	DEFAULT_THROTTLE_MAX_DELAY_MS,
	DEFAULT_THROTTLE_MAX_PAUSE_MS,
	assertBaseUrl,
	assertKnownFields,
	configFailure,
	createSemaphore,
	createStallBreaker,
	createThrottle,
	nonNegativeNumber,
	optionalObject,
	orDefault,
	positiveInteger,
	positiveNumber,
	queueBound,
	resolveCache,
	resolveFetch,
	resolveStaleOnError,
	silentLogger,
	type Fail,
	type Logger,
	type StaleAnswerEvent,
	type StaleOnError,
	type StallBreaker,
	type Throttle,
} from '../core/internal';
import { createAlbumMethods, type AppleMusicAlbumMethods } from './albums';
import { createArtistMethods, type AppleMusicArtistMethods } from './artists';
import { createChartsMethods, type AppleMusicChartsMethods } from './charts';
import {
	APPLE_MUSIC_DEFAULT_RETRY,
	APPLE_MUSIC_DEFAULT_TTL,
	DEFAULT_BASE_URL,
	DEFAULT_CONCURRENCY,
	DEFAULT_REQUEST_TIMEOUT_MS,
	DEFAULT_STOREFRONT,
	DEFAULT_TOKEN_REFRESH_MARGIN_MS,
	type ResolvedRetry,
	type ResolvedTtl,
} from './defaults';
import { APPLE_MUSIC_PROVIDER } from './errors';
import { createGenreMethods, type AppleMusicGenreMethods } from './genres';
import { parseCatalogHref, withoutOwnOrigin } from './href';
import { createMusicVideoMethods, type AppleMusicMusicVideoMethods } from './music-videos';
import type {
	AppleMusicClientBaseConfig,
	AppleMusicClientConfig,
	AppleMusicRawRequestOptions,
	AppleMusicRetryConfig,
	AppleMusicTokenRequest,
	AppleMusicTtlConfig,
} from './options';
import { createPlaylistMethods, type AppleMusicPlaylistMethods } from './playlists';
import { createPreviewMethods, type AppleMusicPreviewMethods } from './previews';
import { createSearchMethods, type AppleMusicSearchMethods } from './search';
import { createSecretScrubber, type SecretScrubber } from './secrets';
import { createSongMethods, type AppleMusicSongMethods } from './songs';
import { createStorefrontMethods, type AppleMusicStorefrontMethods } from './storefronts';
import { createTokenState, type TokenState } from './token-state';
import { createTransport, type Transport } from './transport';
import { assertLanguage, assertStorefront } from './validate';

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
		AppleMusicSearchMethods,
		AppleMusicChartsMethods,
		AppleMusicAlbumMethods,
		AppleMusicArtistMethods,
		AppleMusicSongMethods,
		AppleMusicPlaylistMethods,
		AppleMusicMusicVideoMethods,
		AppleMusicGenreMethods,
		AppleMusicStorefrontMethods,
		AppleMusicPreviewMethods {
	/**
	 * Any GET through the same pipeline (token, queue, retries, 401 renewal, errors). `path` is
	 * what follows the storefront (`'/albums/123'`), a `next` href exactly as Apple returned
	 * it, or a route outside the catalog written from the API root (`'/v1/storefronts'`): a
	 * path that starts with `/v1/` is never appended to the storefront. An absolute URL is
	 * accepted only when it starts with the client's `baseUrl`; any other one, and a path with
	 * a `.` or `..` segment, throws `TypeError` before a request.
	 *
	 * Resolves with the parsed document untouched; every non-ok answer throws, a 404 included
	 * (see `isAppleMusicEmptyRelationship`). `T` is an unchecked cast of that document, by
	 * design: the escape hatch knows no route's shape. Not cached unless `cache: { ttlMs }` is
	 * passed, and then under an entry of its own: it never reads what a typed method stored
	 * for the same route (a remembered miss, an empty page standing in for a 404), and the
	 * typed methods do not read its entries.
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

const fail: Fail = configFailure(APPLE_MUSIC_PROVIDER);

/** Runs a check that is shared with the per-call options, where it throws `TypeError`: for a
 *  value of the configuration the same finding is a `ConfigError`. */
function asConfig(check: () => void): void {
	try {
		check();
	} catch (error) {
		if (error instanceof TypeError) fail(error.message.replace(/^apple-music: /, ''));
		throw error;
	}
}

/** The fields of the configuration that choose the token source. */
type TokenField = 'token' | 'getToken' | 'tokenFreshness';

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
] as const satisfies readonly (keyof AppleMusicClientBaseConfig | TokenField)[];

type MissingConfigField = Exclude<
	keyof AppleMusicClientBaseConfig | TokenField,
	(typeof CONFIG_FIELDS)[number]
>;
const everyConfigFieldListed: [MissingConfigField] extends [never] ? true : MissingConfigField = true;
void everyConfigFieldListed;

const RETRY_FIELDS = Object.keys(APPLE_MUSIC_DEFAULT_RETRY);
const TTL_FIELDS = Object.keys(APPLE_MUSIC_DEFAULT_TTL);

function resolveRetry(given: AppleMusicRetryConfig | undefined): ResolvedRetry {
	const retry = optionalObject(fail, 'retry', given, RETRY_FIELDS);
	function field<K extends keyof ResolvedRetry>(name: K): ResolvedRetry[K] {
		return orDefault<ResolvedRetry[K]>(
			fail,
			`retry.${name}`,
			retry?.[name] as ResolvedRetry[K] | null | undefined,
			APPLE_MUSIC_DEFAULT_RETRY[name],
		);
	}
	const policy: ResolvedRetry = {
		attempts: positiveInteger(fail, 'retry.attempts', field('attempts')),
		retryStatuses: field('retryStatuses'),
		baseDelayMs: nonNegativeNumber(fail, 'retry.baseDelayMs', field('baseDelayMs')),
		maxDelayMs: nonNegativeNumber(fail, 'retry.maxDelayMs', field('maxDelayMs')),
		onLongRetryAfter: field('onLongRetryAfter'),
		jitterMs: nonNegativeNumber(fail, 'retry.jitterMs', field('jitterMs')),
	};
	if (
		!Array.isArray(policy.retryStatuses) ||
		!policy.retryStatuses.every((status) => Number.isInteger(status) && status >= 100 && status <= 599)
	) {
		// A status given as the string '429' would never match and silently never be retried.
		fail('`retry.retryStatuses` must be an array of HTTP status codes (integers 100-599).');
	}
	if (policy.onLongRetryAfter !== 'fail' && policy.onLongRetryAfter !== 'clamp') {
		fail(`\`retry.onLongRetryAfter\` must be 'fail' or 'clamp', got ${String(policy.onLongRetryAfter)}.`);
	}
	return policy;
}

function resolveTtl(given: AppleMusicTtlConfig | undefined): ResolvedTtl {
	const ttl = optionalObject(fail, 'ttl', given, TTL_FIELDS);
	const resolved: Record<string, number> = {};
	for (const name of TTL_FIELDS as (keyof ResolvedTtl)[]) {
		resolved[name] = nonNegativeNumber(
			fail,
			`ttl.${name}`,
			orDefault(fail, `ttl.${name}`, ttl?.[name], APPLE_MUSIC_DEFAULT_TTL[name]),
		);
	}
	return resolved as ResolvedTtl;
}

/** The client's one pause after a throttle answer (see `AppleMusicRetryConfig`): a request
 *  waits out up to `maxDelayMs` of it. Under `'fail'` an unnamed pause doubles past that, so a
 *  server that keeps declining turns the queue into refusals instead of a request per waiter;
 *  under `'clamp'` every pause is cut to it. */
function createClientThrottle(retry: ResolvedRetry): Throttle {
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

/** The token source: exactly one of `token` and `getToken`, and a `tokenFreshness` only with
 *  a supplier. */
interface TokenSource {
	token: string | undefined;
	getToken: ((request: AppleMusicTokenRequest) => string | Promise<string>) | undefined;
	freshness: 'expiry' | 'supplier';
}

function resolveTokenSource(config: AppleMusicClientConfig): TokenSource {
	const { token, getToken } = config;
	if ((token === undefined) === (getToken === undefined)) {
		fail('pass exactly one of `token` and `getToken`.');
	}
	if (token !== undefined && (typeof token !== 'string' || token.trim() === '')) {
		fail('`token` must be a non-empty string.');
	}
	if (getToken !== undefined && typeof getToken !== 'function') fail('`getToken` must be a function.');
	const freshness = orDefault(fail, 'tokenFreshness', config.tokenFreshness, 'expiry');
	if (freshness !== 'expiry' && freshness !== 'supplier') {
		fail(`\`tokenFreshness\` must be 'expiry' or 'supplier', got ${String(freshness)}.`);
	}
	if (freshness === 'supplier' && getToken === undefined) {
		fail("`tokenFreshness: 'supplier'` needs `getToken`: a static `token` has no supplier to ask.");
	}
	return { token, getToken, freshness };
}

/** A caller callback of the configuration: a function, or left out. */
function callbackOf<F>(name: string, value: F | null | undefined): F | undefined {
	const given = orDefault(fail, name, value, undefined);
	if (given !== undefined && typeof given !== 'function') fail(`\`${name}\` must be a function.`);
	return given;
}

/** Everything the factory derives from its configuration, validated. */
interface ClientSettings {
	tokens: TokenSource;
	storefront: string;
	language: string | undefined;
	concurrency: number;
	timeoutMs: number;
	tokenTimeoutMs: number;
	refreshMarginMs: number;
	baseUrl: string;
	onUnauthorized: AppleMusicClientBaseConfig['onUnauthorized'];
	onStale: ((event: StaleAnswerEvent) => unknown) | undefined;
	maxQueueMs: number | false;
	breaker: StallBreaker;
	retry: ResolvedRetry;
	ttl: ResolvedTtl;
	staleOnError: StaleOnError;
}

function resolveSettings(config: AppleMusicClientConfig): ClientSettings {
	if (typeof config !== 'object' || config === null) fail('a configuration object is required.');
	assertKnownFields(fail, '', config, CONFIG_FIELDS);
	const tokens = resolveTokenSource(config);
	const storefront = orDefault(fail, 'storefront', config.storefront, DEFAULT_STOREFRONT);
	asConfig(() => assertStorefront(storefront));
	const language = orDefault(fail, 'language', config.language, undefined);
	if (language !== undefined) asConfig(() => assertLanguage(language));
	const timeoutMs = positiveNumber(
		fail,
		'timeoutMs',
		orDefault(fail, 'timeoutMs', config.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS),
	);
	const allowLoopbackHttp = orDefault(fail, 'allowLoopbackHttp', config.allowLoopbackHttp, false);
	if (typeof allowLoopbackHttp !== 'boolean') fail('`allowLoopbackHttp` must be a boolean.');
	// The developer token follows this URL: https only, and nothing that could send it to
	// another host than the one written.
	const baseUrl = assertBaseUrl(orDefault(fail, 'baseUrl', config.baseUrl, DEFAULT_BASE_URL), {
		provider: APPLE_MUSIC_PROVIDER,
		allowLoopbackHttp,
	});
	const retry = resolveRetry(config.retry);
	return {
		tokens,
		storefront,
		language,
		concurrency: positiveInteger(
			fail,
			'concurrency',
			orDefault(fail, 'concurrency', config.concurrency, DEFAULT_CONCURRENCY),
		),
		timeoutMs,
		tokenTimeoutMs: positiveNumber(
			fail,
			'tokenTimeoutMs',
			orDefault(fail, 'tokenTimeoutMs', config.tokenTimeoutMs, timeoutMs),
		),
		refreshMarginMs: nonNegativeNumber(
			fail,
			'tokenRefreshMarginMs',
			orDefault(
				fail,
				'tokenRefreshMarginMs',
				config.tokenRefreshMarginMs,
				DEFAULT_TOKEN_REFRESH_MARGIN_MS,
			),
		),
		baseUrl,
		onUnauthorized: callbackOf('onUnauthorized', config.onUnauthorized),
		onStale: callbackOf('onStale', config.onStale),
		maxQueueMs: queueBound(fail, 'maxQueueMs', orDefault(fail, 'maxQueueMs', config.maxQueueMs, false)),
		breaker: createStallBreaker(orDefault(fail, 'stallBreaker', config.stallBreaker, undefined), {
			provider: APPLE_MUSIC_PROVIDER,
			// `baseUrl` is `scheme://host[:port][/path]` by now.
			subject: baseUrl.slice(baseUrl.indexOf('//') + 2).split('/')[0] || baseUrl,
		}),
		retry,
		ttl: resolveTtl(config.ttl),
		staleOnError: resolveStaleOnError(config.staleOnError, 'never', APPLE_MUSIC_PROVIDER),
	};
}

function createClientTokens(settings: ClientSettings, logger: Logger, secrets: SecretScrubber): TokenState {
	return createTokenState({
		token: settings.tokens.token,
		getToken: settings.tokens.getToken,
		onUnauthorized: settings.onUnauthorized,
		refreshMarginMs: settings.refreshMarginMs,
		freshness: settings.tokens.freshness,
		timeoutMs: settings.tokenTimeoutMs,
		logger,
		secrets,
	});
}

/** The escape hatch: any GET of the API through the client's pipeline (`AppleMusicClient.request`). */
function createRequestMethod(transport: Transport): AppleMusicClient['request'] {
	return async function request<T = unknown>(
		path: string,
		options?: AppleMusicRawRequestOptions,
	): Promise<T> {
		const own = typeof path === 'string' ? withoutOwnOrigin(path, transport.baseUrl) : path;
		if (own === null) {
			// Never sent anywhere but `baseUrl`, and never silently re-pointed there either.
			throw new TypeError(
				`apple-music: an absolute URL for \`request\` must start with the client's baseUrl ${transport.baseUrl}.`,
			);
		}
		const href = parseCatalogHref(own, transport.storefrontOf(options));
		const envelope = await transport.get({
			kind: 'request',
			root: href.root,
			path: href.path,
			// What the caller names wins over what the path carries.
			query: { ...href.query, ...options?.query },
			options,
			ttlMs: null,
			raw: true,
		});
		return envelope as T;
	};
}

/**
 * Creates a client. Every piece of state — the token memo, the request queue, the requests in
 * flight, the default cache — belongs to the returned object: two clients share nothing.
 * Create one per token.
 *
 * Throws `ConfigError` synchronously for an invalid configuration: an unknown option, a value
 * out of its range, and `null` for any option (leave an option out, or pass `undefined`, for
 * its default). An invalid argument of a method call is a `TypeError` or `RangeError` instead.
 * The library ships no token and reads no environment: pass `token` or `getToken`.
 */
export function createAppleMusicClient(config: AppleMusicClientConfig): AppleMusicClient {
	const settings = resolveSettings(config);
	const { ttl, retry } = settings;
	const secrets = createSecretScrubber();
	// The one logger of the client: it cannot fail a request and prints no token.
	const logger = secrets.logger(orDefault(fail, 'logger', config.logger, silentLogger));

	const transport = createTransport({
		fetch: resolveFetch(config.fetch, APPLE_MUSIC_PROVIDER),
		// The default cache keeps nothing longer than a read can use it: past its time to live
		// an entry only answers a failed read, and only up to `ttl.maxStaleMs`.
		cache: resolveCache(config.cache, APPLE_MUSIC_PROVIDER, {
			maxStaleMs: ttl.maxStaleMs,
			maxBytes: DEFAULT_MEMORY_CACHE_MAX_BYTES,
		}),
		logger,
		semaphore: createSemaphore(settings.concurrency),
		tokens: createClientTokens(settings, logger, secrets),
		secrets,
		baseUrl: settings.baseUrl,
		storefront: settings.storefront,
		language: settings.language,
		timeoutMs: settings.timeoutMs,
		retry,
		ttl,
		staleOnError: settings.staleOnError,
		onStale: settings.onStale,
		throttle: createClientThrottle(retry),
		breaker: settings.breaker,
		maxQueueMs: settings.maxQueueMs,
	});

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
		request: createRequestMethod(transport),
	});
}
