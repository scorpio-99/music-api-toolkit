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
	/** Path of the request that was rejected, without its query. */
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
	/** Ceiling for the computed delay, and the longest `Retry-After` that is waited out: a
	 *  response that asks for a longer pause is NOT retried — the error (`RateLimitError` for
	 *  a 429) surfaces at once with its `retryAfterMs`. Default 10 000. */
	maxDelayMs: number;
	/** Uniform random 0..jitterMs added after the ceiling, so a burst that was throttled
	 *  together does not come back together. Default 500. */
	jitterMs: number;
}

/** Time to live per resource family, in ms. */
export interface AppleMusicTtlConfig {
	/** `/search` and `/search/suggestions`. Default 60 s. */
	searchMs: number;
	/** Default 30 min. */
	chartsMs: number;
	/** An artist without views. Default 6 h. */
	artistMs: number;
	/** A single artist WITH views (latest release, top songs). Default 30 min. */
	artistViewsMs: number;
	/** An artist's relationship and view pages. Default 3 h. */
	artistRelationshipMs: number;
	/** Default 6 h. */
	albumMs: number;
	/** Default 24 h. */
	songMs: number;
	/** Default 24 h. */
	musicVideoMs: number;
	/** Default 6 h. */
	playlistMs: number;
	/** Default 24 h. */
	genresMs: number;
	/** Default 24 h. */
	storefrontsMs: number;
	/** A remembered miss: a single resource that answered 404, and a relationship or view
	 *  route that answered a 404 other than code 40403. Default 10 min: a pre-release id
	 *  appears later. */
	notFoundMs: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** No default above 24 h: catalog content is not held longer without the consumer saying so. */
export const APPLE_MUSIC_DEFAULT_TTL: Readonly<AppleMusicTtlConfig> = Object.freeze({
	searchMs: MINUTE,
	chartsMs: 30 * MINUTE,
	artistMs: 6 * HOUR,
	artistViewsMs: 30 * MINUTE,
	artistRelationshipMs: 3 * HOUR,
	albumMs: 6 * HOUR,
	songMs: 24 * HOUR,
	musicVideoMs: 24 * HOUR,
	playlistMs: 6 * HOUR,
	genresMs: 24 * HOUR,
	storefrontsMs: 24 * HOUR,
	notFoundMs: 10 * MINUTE,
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
	 *  `exp`, and once per 401 — never per request: concurrent requests share one call, and
	 *  while the held token stays inside `tokenRefreshMarginSeconds` (a device clock running
	 *  fast, a supplier that vends its stored copy or a short lifetime) the `expiring` ask is
	 *  repeated at most once a minute. Must resolve with a signed token. A call that does not
	 *  settle within `tokenTimeoutMs` counts as failed. */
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
	 *  `getStorefront(id).attributes.supportedLanguageTags`.
	 *
	 *  The supported list is short and differs per storefront, which makes "English
	 *  everywhere" a per-storefront choice (observed against the live API, not stated in
	 *  Apple's documentation): the European storefronts (`de`, `fr`, `it`, `es`, …) accept
	 *  their own language plus `en-GB`, so `en-US` is ignored there and the text comes back in
	 *  the storefront's language; `us` and `jp` do not accept `en-GB` and fall back to their
	 *  default, which was English in both when observed. The one tag that yields English in
	 *  all of these is therefore `en-GB`, not `en-US`. The language changes text only (names,
	 *  genre names, editorial notes): availability and charts follow the storefront. */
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
	/** Per attempt, body read included. Greater than 0. Default 15 000. */
	timeoutMs?: number;
	/** The deadline of one `getToken` call, greater than 0. Default: `timeoutMs`. The call
	 *  runs before the request takes a place in the queue, so a supplier that hangs holds up
	 *  only the requests waiting for it; at the deadline each of them rejects with
	 *  `TimeoutError` (a request that still holds a token inside the refresh margin goes out
	 *  with that one instead) and the next request asks again. */
	tokenTimeoutMs?: number;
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
	 *  `{ ttlMs }`: this call's own time to live, a finite number >= 0 (0: fetched, not stored);
	 *  anything else throws `RangeError` before any request. */
	cache?: false | { ttlMs: number };
}

export interface AppleMusicPageOptions {
	limit?: number;
	offset?: number;
}

export interface AppleMusicCollectOptions extends AppleMusicPageOptions {
	/** Pages to follow through `next`. Default 1, the first page only: a catalog anomaly must
	 *  not turn one call into an unbounded crawl.
	 *
	 *  A follow-up request carries every query parameter of the first one that Apple's `next`
	 *  href does not name itself (`limit`, `sort`, `include`, `extend`, the language), each
	 *  once; `offset` always comes from `next`. `next` is known to drop `limit`. Whether it
	 *  keeps `sort` is unverified against the live API: re-sending it is what keeps the pages
	 *  of one ordering if it does not. */
	maxPages?: number;
}

/** Pages `getAlbumTracks` and `getPlaylistTracks` read at most, the one inside the album or
 *  playlist answer included: enough for every real album and for a playlist of a thousand
 *  tracks and more, and a bound on what one call can cost when a `next` chain does not end. */
export const APPLE_MUSIC_TRACK_PAGE_CAP = 10;

export interface AppleMusicTracksOptions extends AppleMusicRequestOptions {
	/** Pages to read at most, the first one (inside the album or playlist answer) included.
	 *  An integer >= 1, else `RangeError`. Default `APPLE_MUSIC_TRACK_PAGE_CAP`. A list the
	 *  bound cuts comes back with `truncated: true` and the `next` that was not followed. */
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
	/** Required, not empty. There is no artist chart: `types=artists` answers 400. */
	types: readonly AppleMusicChartType[];
	/** A genre ID (not a name) from `getGenres` of the SAME storefront: a genre the
	 *  storefront does not carry answers 400. Genre ids are the same in every storefront, the
	 *  set a storefront carries is not — see `getGenres` for taking names from one storefront
	 *  and ids from another. */
	genre?: string;
	/** Default: Apple's own, `most-played` — popularity without momentum (old hits stay in
	 *  the top rows; a song's `releaseDate` is the only recency signal in the answer).
	 *  Observed against the live API: `daily-global-top` returns the same rows as
	 *  `most-played`, `most-recent` answers 400. */
	chart?: string;
	/** Rows per chart. Apple's default is 20. Observed against the live API, above what
	 *  Apple's documentation states: song and album charts answer up to 200; a chart narrowed
	 *  by `genre` is stable up to 100 and answers an intermittent 500 at 200. */
	limit?: number;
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
	 *  page may miss the newest entries; sort client-side as well. With `maxPages` above 1 it
	 *  is sent again with every follow-up page (see `maxPages`). */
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
	/** Added to what the path carries; a name given here wins over the same name in the path. */
	query?: Record<string, AppleMusicQueryValue>;
}
