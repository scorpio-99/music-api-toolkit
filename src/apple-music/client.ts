import { createSemaphore, resolveCache, resolveFetch, silentLogger } from '../core/index';
import { createAlbumMethods, type AlbumMethods } from './albums';
import { createArtistMethods, type ArtistMethods } from './artists';
import { createChartsMethods, type ChartsMethods } from './charts';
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
import { parseCatalogHref } from './paging';
import { createPlaylistMethods, type PlaylistMethods } from './playlists';
import { createPreviewMethods, type PreviewMethods } from './previews';
import { createSearchMethods, type SearchMethods } from './search';
import { createSongMethods, type SongMethods } from './songs';
import { createStorefrontMethods, type StorefrontMethods } from './storefronts';
import { createTokenState } from './token-state';
import { assertLanguage, assertStorefront, createTransport } from './transport';

const DEFAULT_BASE_URL = 'https://api.music.apple.com';
const DEFAULT_STOREFRONT = 'us';
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TOKEN_REFRESH_MARGIN_SECONDS = 300;

/** A typed client for the Apple Music CATALOG, authorised by a developer token alone: no
 *  Music User Token, no library, no playback. Failures throw (core's error classes and
 *  `AppleMusicError`); `null` and an empty list are answers, never a swallowed error. */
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
	 * Any catalog GET through the same pipeline (token, queue, retries, 401 renewal, errors).
	 * `path` is what follows the storefront (`'/albums/123'`), or a `next` href exactly as
	 * Apple returned it. Not cached unless `cache: { ttlMs }` is passed. Resolves with the
	 * parsed envelope untouched; every non-ok answer throws (see `isEmptyRelationship`).
	 */
	request<T = unknown>(path: string, options?: AppleMusicRawRequestOptions): Promise<T>;
}

function positiveInteger(name: string, value: number): number {
	if (!Number.isInteger(value) || value < 1) {
		throw new RangeError(`apple-music: \`${name}\` must be an integer >= 1, got ${String(value)}.`);
	}
	return value;
}

function nonNegative(name: string, value: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw new RangeError(`apple-music: \`${name}\` must be a number >= 0, got ${String(value)}.`);
	}
	return value;
}

function resolveRetry(retry: Partial<AppleMusicRetryPolicy> | undefined): AppleMusicRetryPolicy {
	const policy = { ...APPLE_MUSIC_DEFAULT_RETRY, ...retry };
	positiveInteger('retry.maxAttempts', policy.maxAttempts);
	nonNegative('retry.baseDelayMs', policy.baseDelayMs);
	nonNegative('retry.maxDelayMs', policy.maxDelayMs);
	nonNegative('retry.jitterMs', policy.jitterMs);
	if (!Array.isArray(policy.retryStatuses)) {
		throw new TypeError('apple-music: `retry.retryStatuses` must be an array of status codes.');
	}
	return policy;
}

function resolveTtl(ttl: Partial<AppleMusicTtlConfig> | undefined): AppleMusicTtlConfig {
	const resolved = { ...APPLE_MUSIC_DEFAULT_TTL, ...ttl };
	for (const [name, value] of Object.entries(resolved)) nonNegative(`ttl.${name}`, value);
	return resolved;
}

/**
 * Creates a client. Every piece of state — the token memo, the request queue, the requests in
 * flight, the default cache — belongs to the returned object: two clients share nothing.
 * Create one per token.
 *
 * Throws synchronously for an invalid configuration (`TypeError` / `RangeError`). The library
 * ships no token and reads no environment: pass `token` or `getToken`.
 */
export function createAppleMusicClient(config: AppleMusicClientConfig): AppleMusicClient {
	if (typeof config !== 'object' || config === null) {
		throw new TypeError('apple-music: a configuration object is required.');
	}
	const hasToken = config.token !== undefined;
	const hasSupplier = config.getToken !== undefined;
	if (hasToken === hasSupplier) {
		throw new TypeError('apple-music: pass exactly one of `token` and `getToken`.');
	}
	if (hasToken && (typeof config.token !== 'string' || config.token.trim() === '')) {
		throw new TypeError('apple-music: `token` must be a non-empty string.');
	}
	if (hasSupplier && typeof config.getToken !== 'function') {
		throw new TypeError('apple-music: `getToken` must be a function.');
	}

	const storefront = config.storefront ?? DEFAULT_STOREFRONT;
	assertStorefront(storefront);
	if (config.language !== undefined) assertLanguage(config.language);
	const concurrency = positiveInteger('concurrency', config.concurrency ?? DEFAULT_CONCURRENCY);
	const timeoutMs = nonNegative('timeoutMs', config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	const refreshMarginSeconds = nonNegative(
		'tokenRefreshMarginSeconds',
		config.tokenRefreshMarginSeconds ?? DEFAULT_TOKEN_REFRESH_MARGIN_SECONDS,
	);
	const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
	if (baseUrl === '') throw new TypeError('apple-music: `baseUrl` must not be empty.');
	const logger = config.logger ?? silentLogger;

	const transport = createTransport({
		fetch: resolveFetch(config.fetch),
		cache: resolveCache(config.cache),
		logger,
		semaphore: createSemaphore(concurrency),
		tokens: createTokenState({
			token: config.token,
			getToken: config.getToken,
			onUnauthorized: config.onUnauthorized,
			refreshMarginSeconds,
			logger,
		}),
		baseUrl,
		storefront,
		language: config.language,
		timeoutMs,
		retry: resolveRetry(config.retry),
		ttl: resolveTtl(config.ttl),
	});

	async function request<T = unknown>(path: string, options?: AppleMusicRawRequestOptions): Promise<T> {
		const href = parseCatalogHref(path, transport.storefrontOf(options));
		const envelope = await transport.get({
			path: href.path,
			// What the caller names wins over what the path carries.
			query: { ...href.query, ...options?.query },
			options,
			ttlMs: null,
		});
		return envelope as T;
	}

	return {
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
	};
}
