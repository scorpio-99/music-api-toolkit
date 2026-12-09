import type { Cache, FetchLike, Logger } from '../core/index';
import type { AppleMusicArtistViewName } from './types';

/** The queue lane of a request. A background crawl (`low`) never waits ahead of something a
 *  user is looking at (`high`). */
export type AppleMusicPriority = 'high' | 'normal' | 'low';

export interface AppleMusicTokenRequest {
	/** `initial`: no usable token is held. `expiring`: the held token is inside
	 *  `tokenRefreshMarginSeconds`. `unauthorized`: Apple answered 401 for `rejectedToken` —
	 *  sign a new token, do not hand back a stored copy of the same one. */
	reason: 'initial' | 'expiring' | 'unauthorized';
	rejectedToken?: string;
}

export interface AppleMusicUnauthorizedEvent {
	rejectedToken: string;
	/** Path and query of the request that was rejected. */
	path: string;
	/** Whether `getToken` supplied a different token afterwards. */
	renewed: boolean;
}

export interface AppleMusicRetryPolicy {
	/** Total attempts per request, the first included. Default 3. */
	maxAttempts: number;
	/** Statuses that are retried. Default 429, 500, 502, 503, 504. A timeout, a network
	 *  failure and 401 never are. */
	retryStatuses: readonly number[];
	/** First back-off when the response has no usable `Retry-After`; doubles per attempt.
	 *  Default 500. */
	baseDelayMs: number;
	/** Ceiling for the computed delay AND for a `Retry-After`. Default 10 000. */
	maxDelayMs: number;
	/** Uniform random 0..jitterMs added after the ceiling, so a burst that was throttled
	 *  together does not come back together. Default 500. */
	jitterMs: number;
}

/** Time to live per resource family, in ms. */
export interface AppleMusicTtlConfig {
	/** `/search` and `/search/suggestions`. Default 60 s. */
	search: number;
	/** Default 30 min. */
	charts: number;
	/** An artist without views. Default 6 h. */
	artist: number;
	/** A single artist WITH views (latest release, top songs). Default 30 min. */
	artistViews: number;
	/** An artist's relationship and view pages. Default 3 h. */
	artistRelationship: number;
	/** Default 6 h. */
	album: number;
	/** Default 24 h. */
	song: number;
	/** Default 24 h. */
	musicVideo: number;
	/** Default 6 h. */
	playlist: number;
	/** Default 24 h. */
	genres: number;
	/** Default 24 h. */
	storefronts: number;
	/** A remembered miss (a single resource that answered 404). Default 10 min: a
	 *  pre-release id appears later. */
	notFound: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** No default above 24 h: catalog content is not held longer without the consumer saying so. */
export const APPLE_MUSIC_DEFAULT_TTL: Readonly<AppleMusicTtlConfig> = Object.freeze({
	search: MINUTE,
	charts: 30 * MINUTE,
	artist: 6 * HOUR,
	artistViews: 30 * MINUTE,
	artistRelationship: 3 * HOUR,
	album: 6 * HOUR,
	song: 24 * HOUR,
	musicVideo: 24 * HOUR,
	playlist: 6 * HOUR,
	genres: 24 * HOUR,
	storefronts: 24 * HOUR,
	notFound: 10 * MINUTE,
});

export const APPLE_MUSIC_DEFAULT_RETRY: Readonly<AppleMusicRetryPolicy> = Object.freeze({
	maxAttempts: 3,
	retryStatuses: Object.freeze([429, 500, 502, 503, 504]),
	baseDelayMs: 500,
	maxDelayMs: 10_000,
	jitterMs: 500,
});

/** The resources that can be fetched by a list of ids. */
export type AppleMusicBatchResource = 'songs' | 'albums' | 'music-videos' | 'artists' | 'playlists';

/** Ids Apple accepts in ONE request, per resource type. Above it the API answers 400 with
 *  code 40010 ("Too Many Ids"). */
export const APPLE_MUSIC_ID_CAPS: Readonly<Record<AppleMusicBatchResource, number>> = Object.freeze({
	songs: 300,
	albums: 100,
	'music-videos': 100,
	artists: 50,
	playlists: 50,
});

/** Ids per request when a call names no `chunkSize`. Songs sit below their cap on purpose:
 *  with `include`, a 300-song answer is very large. */
export const APPLE_MUSIC_DEFAULT_CHUNK_SIZES: Readonly<Record<AppleMusicBatchResource, number>> =
	Object.freeze({
		songs: 100,
		albums: 100,
		'music-videos': 100,
		artists: 50,
		playlists: 50,
	});

export interface AppleMusicClientConfig {
	/** A static developer token. Exactly one of `token` / `getToken` is required. */
	token?: string;
	/** Supplies the developer token. Called when none is held, when the held one nears its
	 *  `exp`, and once per 401 — never per request. Must resolve with a signed token. */
	getToken?: (request: AppleMusicTokenRequest) => string | Promise<string>;
	/** Told about a 401, once per rejected token, after the renewal was tried. An observer,
	 *  not a renewal mechanism: that is `getToken`. */
	onUnauthorized?: (event: AppleMusicUnauthorizedEvent) => void;

	/** Default storefront: two lower-case letters. Default `'us'`. The catalog is per
	 *  storefront — availability, charts, the genre set and the default language differ. */
	storefront?: string;
	/** Default `l=` language tag (`'en-GB'`, `'de-DE'`). Default: none, which is the
	 *  storefront's own default language. A tag the storefront does not support is silently
	 *  IGNORED by the API (no error, the default comes back): check
	 *  `getStorefront(id).attributes.supportedLanguageTags`. */
	language?: string;

	/** Default: the platform `fetch`. */
	fetch?: FetchLike;
	/** Default: a memory cache of this client's own. `false`: nothing is stored; requests in
	 *  flight are still shared. */
	cache?: Cache | false;
	/** Default: silent. */
	logger?: Logger;
	ttl?: Partial<AppleMusicTtlConfig>;

	/** Concurrent requests of this client. Default 6. Apple documents no rate limit; a 429 is
	 *  the only signal. Two clients do not share the budget: create one per token. */
	concurrency?: number;
	/** Per attempt, body read included. Default 15 000. */
	timeoutMs?: number;
	retry?: Partial<AppleMusicRetryPolicy>;
	/** `getToken` is asked again once the held token's `exp` is closer than this. Default 300. */
	tokenRefreshMarginSeconds?: number;
	/** Default `'https://api.music.apple.com'`. For tests and proxies. */
	baseUrl?: string;
}

export interface AppleMusicRequestOptions {
	/** Overrides the client's storefront for this call. */
	storefront?: string;
	/** Overrides the client's language; `null` sends no `l=` at all. */
	language?: string | null;
	/** Default `'normal'`. */
	priority?: AppleMusicPriority;
	/** Skips the stored answer, fetches, and overwrites it on success. A failed refresh
	 *  throws and leaves the stored answer in place. */
	refresh?: boolean;
	/** `false`: this call neither reads nor writes the cache and shares no request in flight.
	 *  `{ ttlMs }`: this call's own time to live. */
	cache?: false | { ttlMs: number };
}

export interface AppleMusicPageOptions {
	limit?: number;
	offset?: number;
}

export interface AppleMusicCollectOptions extends AppleMusicPageOptions {
	/** Pages to follow through `next`. Default 1, the first page only: a catalog anomaly must
	 *  not turn one call into an unbounded crawl. */
	maxPages?: number;
}

export interface AppleMusicBatchOptions {
	/** Ids per request. Default `APPLE_MUSIC_DEFAULT_CHUNK_SIZES`; above the resource's entry
	 *  in `APPLE_MUSIC_ID_CAPS` the call throws `RangeError` before any request. */
	chunkSize?: number;
}

export type AppleMusicSearchType = 'artists' | 'albums' | 'songs' | 'playlists' | 'music-videos';

/** `limit`: Apple's default is 5; the maximum of 25 is per Apple documentation and is not
 *  enforced here. */
export interface AppleMusicSearchOptions extends AppleMusicRequestOptions, AppleMusicPageOptions {
	/** Default: all five. */
	types?: readonly AppleMusicSearchType[];
}

export interface AppleMusicSuggestionsOptions extends AppleMusicRequestOptions {
	/** Default `['terms', 'topResults']`. `['topResults']` alone suppresses term completions. */
	kinds?: readonly ('terms' | 'topResults')[];
	/** Resource types for `topResults`. Default: all five. */
	types?: readonly AppleMusicSearchType[];
	/** 1..10. Above 10 the API answers 400 (code 40005); the client throws `RangeError` first. */
	limit?: number;
}

export type AppleMusicChartType = 'songs' | 'albums' | 'music-videos' | 'playlists';

export interface AppleMusicChartsOptions extends AppleMusicRequestOptions, AppleMusicPageOptions {
	/** Required, not empty. There is no artist chart. */
	types: readonly AppleMusicChartType[];
	/** A genre ID (not a name) from `getGenres` of the SAME storefront: a genre the
	 *  storefront does not carry answers 400. */
	genre?: string;
	/** Default: Apple's own, `most-played` — popularity without momentum. */
	chart?: string;
	with?: readonly ('dailyGlobalTopCharts' | 'cityCharts')[];
}

/** `artists` and `albums` are in use; the other names are per Apple documentation. */
export type AppleMusicSongRelationship = 'artists' | 'albums' | 'genres' | 'composers' | 'music-videos';

export interface AppleMusicSongOptions extends AppleMusicRequestOptions {
	/** `['artists']` is the authoritative performer source; `['albums']` the reliable
	 *  song → album bridge. */
	include?: readonly AppleMusicSongRelationship[];
	extend?: readonly ('audioVariants' | (string & {}))[];
}

/** `tracks` and `artists` are in use; `genres` and `record-labels` are per Apple documentation. */
export type AppleMusicAlbumRelationship = 'tracks' | 'artists' | 'genres' | 'record-labels';

export interface AppleMusicAlbumOptions extends AppleMusicRequestOptions {
	/** Sent exactly as listed: name `tracks` rather than relying on Apple's defaults. */
	include?: readonly AppleMusicAlbumRelationship[];
	extend?: readonly ('editorialNotes' | (string & {}))[];
}

/** As `include` values: per Apple documentation. */
export type AppleMusicArtistRelationship = 'albums' | 'songs' | 'music-videos' | 'playlists' | 'genres';

export interface AppleMusicArtistBatchOptions extends AppleMusicRequestOptions, AppleMusicBatchOptions {
	include?: readonly AppleMusicArtistRelationship[];
	/** `editorialArtwork` and `editorialVideo` need a Music User Token: with a developer
	 *  token they answer 400 or are silently ignored. */
	extend?: readonly string[];
}

export interface AppleMusicArtistOptions extends AppleMusicRequestOptions {
	views?: readonly AppleMusicArtistViewName[];
	include?: readonly AppleMusicArtistRelationship[];
	/** See `AppleMusicArtistBatchOptions.extend`. */
	extend?: readonly string[];
}

export interface AppleMusicArtistRelationshipOptions
	extends AppleMusicRequestOptions, AppleMusicCollectOptions {
	/** Undocumented by Apple but honoured on `albums` and `music-videos`. Without it a limited
	 *  page may miss the newest entries; sort client-side as well. */
	sort?: '-releaseDate' | 'releaseDate';
}

/** `tracks` is in use; `curator` is per Apple documentation. */
export type AppleMusicPlaylistRelationship = 'tracks' | 'curator';

export interface AppleMusicPlaylistOptions extends AppleMusicRequestOptions {
	include?: readonly AppleMusicPlaylistRelationship[];
	extend?: readonly string[];
}

/** `albums` and `songs` are in use; `artists` and `genres` are per Apple documentation. */
export type AppleMusicMusicVideoRelationship = 'albums' | 'songs' | 'artists' | 'genres';

export interface AppleMusicMusicVideoOptions extends AppleMusicRequestOptions {
	include?: readonly AppleMusicMusicVideoRelationship[];
	extend?: readonly string[];
}

/** A query value of the escape hatch. Lists are joined with commas. */
export type AppleMusicQueryValue = string | number | readonly string[] | undefined;

export interface AppleMusicRawRequestOptions extends AppleMusicRequestOptions {
	query?: Record<string, AppleMusicQueryValue>;
}
