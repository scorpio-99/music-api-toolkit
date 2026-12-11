import { DEFAULT_TIMEOUT_MS, HOUR_MS, MINUTE_MS } from '../core/internal';
import type { AppleMusicBatchResource, AppleMusicRetryConfig, AppleMusicTtlConfig } from './options';

/** Every field of `AppleMusicTtlConfig` as the client applies it, in ms. No default above
 *  24 h: catalog content is not held longer without the consumer saying so. */
export const APPLE_MUSIC_DEFAULT_TTL: { readonly [K in keyof AppleMusicTtlConfig]-?: number } = Object.freeze(
	{
		searchMs: MINUTE_MS,
		chartsMs: 30 * MINUTE_MS,
		artistMs: 6 * HOUR_MS,
		artistViewsMs: 30 * MINUTE_MS,
		artistRelationshipMs: 3 * HOUR_MS,
		albumMs: 6 * HOUR_MS,
		songMs: 24 * HOUR_MS,
		musicVideoMs: 24 * HOUR_MS,
		playlistMs: 6 * HOUR_MS,
		genresMs: 24 * HOUR_MS,
		storefrontsMs: 24 * HOUR_MS,
		notFoundMs: 10 * MINUTE_MS,
		maxStaleMs: 24 * HOUR_MS,
	},
);

/** Every field of `AppleMusicRetryConfig` as the client applies it when the configuration
 *  leaves it out: 3 attempts; 429, 500, 502, 503 and 504 retried; a 500 ms base pause or
 *  back-off; a 10 s ceiling, above which a throttle pause fails instead of being waited out;
 *  500 ms of jitter on the back-off of a status that is no throttle answer. */
export const APPLE_MUSIC_DEFAULT_RETRY: {
	readonly [K in keyof AppleMusicRetryConfig]-?: Exclude<AppleMusicRetryConfig[K], undefined>;
} = Object.freeze({
	attempts: 3,
	retryStatuses: Object.freeze([429, 500, 502, 503, 504]),
	baseDelayMs: 500,
	maxDelayMs: 10_000,
	jitterMs: 500,
	onLongRetryAfter: 'fail',
});

/** The time to live a client applies, every field set. */
export type ResolvedTtl = typeof APPLE_MUSIC_DEFAULT_TTL;
/** The retry settings a client applies, every field set. */
export type ResolvedRetry = typeof APPLE_MUSIC_DEFAULT_RETRY;

/** Ids Apple accepts in ONE request, per resource type. Above it the API answers 400 with
 *  code 40010 ("Too Many Ids"), whose message names the cap. Observed against the live API in
 *  one storefront by an integrating app; not checked against Apple's current reference, and a
 *  storefront or a later API version may differ: on a 40010, pass a smaller `chunkSize`. */
export const APPLE_MUSIC_ID_CAPS: Readonly<Record<AppleMusicBatchResource, number>> = Object.freeze({
	songs: 300,
	albums: 100,
	'music-videos': 100,
	artists: 50,
	playlists: 50,
});

/** Ids per request when a call names no `chunkSize`. Songs sit below their cap on purpose:
 *  with `include`, a 300-song answer is very large. `songs` 100 and `artists` 50 are used in
 *  production by an integrating app. `playlists` sits at 25, below its observed cap, because
 *  no production use backs a larger figure. */
export const APPLE_MUSIC_DEFAULT_CHUNK_SIZES: Readonly<Record<AppleMusicBatchResource, number>> =
	Object.freeze({
		songs: 100,
		albums: 100,
		'music-videos': 100,
		artists: 50,
		playlists: 25,
	});

/** The most `maxPages` a call accepts; above it the call throws `RangeError` before any
 *  request. A walk is a chain of requests the server steers: it needs a ceiling the caller
 *  cannot lift by accident. */
export const APPLE_MUSIC_MAX_PAGES = 100;

/** Pages `getAlbumTracks` and `getPlaylistTracks` read when the call names no `maxPages`, the
 *  one inside the album or playlist answer included: enough for every real album and for a
 *  playlist of a thousand tracks and more, and a bound on what one call costs by default. */
export const APPLE_MUSIC_DEFAULT_TRACK_PAGES = 10;

// The client's own defaults: not exported from the module.
export const DEFAULT_BASE_URL = 'https://api.music.apple.com';
export const DEFAULT_STOREFRONT = 'us';
export const DEFAULT_CONCURRENCY = 6;
export const DEFAULT_REQUEST_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
export const DEFAULT_TOKEN_REFRESH_MARGIN_MS = 300_000;
