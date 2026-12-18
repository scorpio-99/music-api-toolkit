import type {
	Cache,
	FetchLike,
	Logger,
	QueueTicket,
	RequestPriority,
	StaleAnswerEvent,
	StaleOnError,
	StallBreakerOptions,
} from '../core/internal';
import type { AppleMusicArtistViewName } from './types';

export interface AppleMusicTokenRequest {
	/** `initial`: no usable token is held. `expiring`: the held token is inside
	 *  `tokenRefreshMarginMs`. `recheck` (only with `tokenFreshness: 'supplier'`): a token is
	 *  held and not near its `exp`; the supplier is asked whether it still is the one to use.
	 *  `unauthorized`: Apple answered 401 for `rejectedToken` — sign a new token, do not hand
	 *  back a stored copy of the same one. */
	readonly reason: 'initial' | 'expiring' | 'recheck' | 'unauthorized';
	readonly rejectedToken?: string;
}

export interface AppleMusicUnauthorizedEvent {
	/** The rejected token in full, so that the observer can tell which one it was: the event
	 *  must not be logged as it stands. */
	readonly rejectedToken: string;
	/** Path of the request that was rejected, without its query. */
	readonly path: string;
	/** Whether `getToken` supplied a different token afterwards. */
	readonly renewed: boolean;
}

/**
 * Repeats and pauses; every field is optional, and one left out (or `undefined`) takes its
 * value from `APPLE_MUSIC_DEFAULT_RETRY`. A THROTTLE ANSWER (429, 503) says the client is too
 * fast, not that one request failed: it pauses EVERY request of the client, queued and new, for
 * its `Retry-After` (at most 300 000 ms, core's `DEFAULT_THROTTLE_MAX_PAUSE_MS`), or without a
 * usable one for `baseDelayMs`, doubling with every further throttle answer of the client
 * (answers to requests that were already on the wire together count once) up to 60 000 ms
 * (`DEFAULT_THROTTLE_MAX_DELAY_MS`), and back to `baseDelayMs` after the first answer that is
 * not one. A request waits out a pause of up to `maxDelayMs`; while a longer one is in force
 * it is not sent: it rejects at once with `AppleMusicRateLimitError` (`status` of the answer
 * that started the pause, `retryAfterMs` = what is left of it). The throttled request itself
 * is repeated after the pause while `attempts` are left. Any other retried status backs off
 * that request alone: `baseDelayMs` doubling per attempt up to `maxDelayMs`, plus jitter.
 */
export interface AppleMusicRetryConfig {
	/** Total attempts per request, the first included. An integer >= 1. Default 3. */
	attempts?: number | undefined;
	/** Statuses that are retried, integers 100–599. Default 429, 500, 502, 503, 504. A timeout,
	 *  a network failure and 401 never are. A 429 or 503 pauses the client whether it is listed
	 *  or not; listed, the request that received it is repeated after the pause. */
	retryStatuses?: readonly number[] | undefined;
	/** The pause after a throttle answer without a usable `Retry-After`, and the first back-off
	 *  of any other retried status, in ms, >= 0. Default 500. */
	baseDelayMs?: number | undefined;
	/** The longest pause a request waits out, and the ceiling of the back-off of a status that
	 *  is not a throttle answer, in ms, >= 0. A throttle answer that asks for a longer pause (or
	 *  a pause of the client that has doubled past it) is NOT waited for: the request that
	 *  received it fails at once with its `retryAfterMs` (`AppleMusicRateLimitError` for a 429),
	 *  and every request is refused until the pause is over, unless `onLongRetryAfter` says
	 *  otherwise. Default 10 000. */
	maxDelayMs?: number | undefined;
	/** What happens with a pause above `maxDelayMs`. `'fail'` (default): as described there —
	 *  a request sent earlier than the server asked is one more request it has said it will
	 *  refuse. `'clamp'`: every pause is cut to `maxDelayMs` (also the doubled one) and waited
	 *  out, and the throttled request is repeated while attempts are left, for a caller that
	 *  would rather spend an attempt than show a failure (Apple documents no rate limit, so the
	 *  header is the only figure there is, and it is not always exact). Anything else is a
	 *  `ConfigError`. */
	onLongRetryAfter?: 'fail' | 'clamp' | undefined;
	/** Uniform random 0..jitterMs, in ms, added to the back-off of a status that is not a
	 *  throttle answer, so requests that failed together do not come back together. Default
	 *  500. */
	jitterMs?: number | undefined;
}

/** Time to live per resource family, in ms: each a finite number >= 0, where 0 means fetched
 *  and never stored. A field left out (or `undefined`) takes its value from
 *  `APPLE_MUSIC_DEFAULT_TTL`. */
export interface AppleMusicTtlConfig {
	/** `/search` and `/search/suggestions`. Default 60 s. */
	searchMs?: number | undefined;
	/** Default 30 min. */
	chartsMs?: number | undefined;
	/** An artist without views. Default 6 h. */
	artistMs?: number | undefined;
	/** A single artist WITH views (latest release, top songs). Default 30 min. */
	artistViewsMs?: number | undefined;
	/** An artist's relationship and view pages. Default 3 h. */
	artistRelationshipMs?: number | undefined;
	/** Default 6 h. */
	albumMs?: number | undefined;
	/** Default 24 h. */
	songMs?: number | undefined;
	/** Default 24 h. */
	musicVideoMs?: number | undefined;
	/** Default 6 h. */
	playlistMs?: number | undefined;
	/** Default 24 h. */
	genresMs?: number | undefined;
	/** Default 24 h. */
	storefrontsMs?: number | undefined;
	/** A remembered miss: a single resource that answered 404, an id-list request that was
	 *  answered without any entry, and a relationship or view route that answered a 404 other
	 *  than code 40403. Default 10 min: a pre-release id appears later. */
	notFoundMs?: number | undefined;
	/** How old a stored copy may be to answer a failed request, measured from when it was
	 *  stored; read only when `staleOnError` is not `'never'`. Default 24 h, like the longest
	 *  default lifetime here; 0: never. */
	maxStaleMs?: number | undefined;
}

/** The resources that can be fetched by a list of ids. */
export type AppleMusicBatchResource = 'songs' | 'albums' | 'music-videos' | 'artists' | 'playlists';

/** What `createAppleMusicClient` takes besides the developer token (see
 *  `AppleMusicClientConfig`, which adds exactly one of `token` and `getToken`). */
export interface AppleMusicClientBaseConfig {
	/** Told about a 401, once per rejected token, after the renewal was tried. An observer,
	 *  not a renewal mechanism: that is `getToken`. Default: none. Its outcome is not waited
	 *  for and cannot fail the request: a throw or the rejection of a returned promise is
	 *  logged at `warn`. */
	onUnauthorized?: ((event: AppleMusicUnauthorizedEvent) => unknown) | undefined;

	/** Default storefront: two lower-case letters. Default `'us'`. The catalog is per
	 *  storefront — availability, charts, the genre set and the default language differ. */
	storefront?: string | undefined;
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
	language?: string | undefined;

	/** Default: the platform `fetch`. */
	fetch?: FetchLike | undefined;
	/** Default: a memory cache of this client's own (core's `createMemoryCache`, at most 500
	 *  entries and `DEFAULT_MEMORY_CACHE_MAX_BYTES` of JSON text), which drops an entry once it
	 *  is past its time to live and older than `ttl.maxStaleMs`. `false`: nothing is stored;
	 *  requests in flight are still shared. */
	cache?: Cache | false | undefined;
	/** Default: silent. A logger that throws or rejects never fails a request, and no line
	 *  carries a developer token: one quoted by a server is replaced with `[redacted]`. */
	logger?: Logger | undefined;
	/** Time to live per resource family; the fields named here replace their defaults
	 *  (`APPLE_MUSIC_DEFAULT_TTL`, none above 24 h: catalog content is not held longer unless
	 *  the consumer says so). Each is a finite number of ms >= 0, where 0 stores nothing; an
	 *  unknown field is a `ConfigError`, so a misspelt name cannot leave a default in force
	 *  silently. */
	ttl?: AppleMusicTtlConfig | undefined;
	/** Whether a cached read whose request failed may be answered from an older stored copy
	 *  (the package-wide `StaleOnError` rule). Default `'never'`: a failure always surfaces,
	 *  because an old answer handed out in its place cannot be told from a fresh one.
	 *  `'reads'`: a read without `refresh` may be answered that way; `'reads-and-refresh'`: a
	 *  failed `refresh` too (a reload that fails keeps what was shown). Never from a copy
	 *  older than `ttl.maxStaleMs`, never after a 401 or 403, never from a remembered miss
	 *  (a `null`, an empty relationship page), and never for a read that is not cached
	 *  (`cache: false`, `request` without `cache: { ttlMs }`). Use it with `onStale`.
	 *  Anything else is a `ConfigError`. */
	staleOnError?: StaleOnError | undefined;
	/** Default: none. Called every time a read is answered from an older copy because its
	 *  request failed, before that read resolves: the one signal that the answer is not the
	 *  catalog's present state. Once per request that failed; callers that joined one request
	 *  share its one call. Never called under `staleOnError: 'never'`. Its outcome is not
	 *  waited for and cannot fail the read.
	 *
	 *  The event's `provider` is `'apple-music'`; its `kind` is the resource family of the
	 *  read: `songs`, `albums` (an album's track pages included), `artists` (an artist's
	 *  relationship and view pages included), `playlists` (a playlist's track pages included),
	 *  `music-videos`, `charts`, `search` (suggestions included), `genres`, `storefronts`, and
	 *  `request` for the escape hatch. An open list: a release may add a kind. */
	onStale?: ((event: StaleAnswerEvent) => unknown) | undefined;

	/** Concurrent requests of this client, an integer >= 1. Default 6. Apple documents no rate
	 *  limit; a 429 is the only signal. Two clients do not share the budget: create one per
	 *  token. */
	concurrency?: number | undefined;
	/** Per attempt, body read included, from the moment the request is sent: time spent
	 *  waiting for a slot or a pause is not part of it (`maxQueueMs` bounds that). Greater than
	 *  0. Default 15 000. */
	timeoutMs?: number | undefined;
	/** The longest a request waits for its turn (a slot, a pause after a throttle answer),
	 *  from the moment it is asked for until it is sent; not the `getToken` call before it, not
	 *  the time on the wire. A request not sent in time rejects with core's `TimeoutError`
	 *  with `queued: true`, without being sent. Every request of a call has its own bound (each
	 *  page of a walk, each chunk of an id list, each repeat). A positive number, or `false`
	 *  (default): no bound. A read that joins a request already under way for the same entry
	 *  shares that request and its bound. */
	maxQueueMs?: number | false | undefined;
	/** After `failures` requests in a row that were sent and timed out or lost their connection,
	 *  every request is refused (core's `StalledError`, nothing sent) for `cooldownMs`: what is
	 *  queued behind a stalled host fails at once instead of a timeout apart. Then requests are
	 *  sent again, and the first one that stalls opens it again. Default `{ failures: 2,
	 *  cooldownMs: 10 000 }` (`DEFAULT_STALL_FAILURES`, `DEFAULT_STALL_COOLDOWN_MS`); `false`:
	 *  off. On a flaky link two timeouts in a row may trip it while the host is fine. */
	stallBreaker?: StallBreakerOptions | false | undefined;
	/** The deadline of one `getToken` call, greater than 0. Default: `timeoutMs`. The call
	 *  runs before the request takes a place in the queue, so a supplier that hangs holds up
	 *  only the requests waiting for it; at the deadline each of them rejects with
	 *  `TimeoutError` (a request that still holds a token inside the refresh margin goes out
	 *  with that one instead) and the next request asks again. A `recheck` is waited for by
	 *  no request. */
	tokenTimeoutMs?: number | undefined;
	/** Repeats of a throttled or failing request; the fields named here replace their defaults
	 *  (`APPLE_MUSIC_DEFAULT_RETRY`: 3 attempts, 500 ms base, 10 s ceiling). Bounded because
	 *  Apple documents no rate limit: every repeat counts against a budget nobody can read.
	 *  `attempts` is an integer >= 1 (1: never repeat), the delays are numbers >= 0. */
	retry?: AppleMusicRetryConfig | undefined;
	/** `getToken` is asked again once the held token's `exp` is closer than this, in ms; a
	 *  number >= 0. Default 300 000 (5 min): longer than a request can wait in the queue and
	 *  be retried, so none goes out with a token that runs out on the way. */
	tokenRefreshMarginMs?: number | undefined;
	/** Default `'https://api.music.apple.com'`. For tests and proxies: the developer token is
	 *  sent to this host. `https://host[:port][/path]` only (core's `assertBaseUrl`): no other
	 *  scheme, no user name or password, query or fragment, no `.`/`..` segment; anything else
	 *  is a `ConfigError`. Trailing slashes are dropped. */
	baseUrl?: string | undefined;
	/** `true` also accepts `http://` for a loopback host (`localhost`, `127.x.x.x`, `[::1]`) as
	 *  `baseUrl`, for a local test server; every other host needs `https://` whatever this says.
	 *  Default `false`. */
	allowLoopbackHttp?: boolean | undefined;
}

/** The configuration of `createAppleMusicClient`: the base settings and exactly one of a
 *  static `token` and a `getToken` supplier. */
export type AppleMusicClientConfig = AppleMusicClientBaseConfig &
	(
		| {
				/** A static developer token: a signed JWT, trimmed before use. */
				token: string;
				getToken?: undefined;
				/** Only read with `getToken`: a static token has no supplier to ask. */
				tokenFreshness?: undefined;
		  }
		| {
				token?: undefined;
				/** Supplies the developer token. Called when none is held, when the held one nears
				 *  its `exp`, and once per 401 — never per request: concurrent requests share one
				 *  call, and while the held token stays inside `tokenRefreshMarginMs` (a device
				 *  clock running fast, a supplier that vends its stored copy or a short lifetime)
				 *  the `expiring` ask is repeated at most once a minute. Must resolve with a signed
				 *  token. A call that does not settle within `tokenTimeoutMs` counts as failed.
				 *
				 *  A supplier that throws or rejects never becomes an unhandled rejection, and it
				 *  fails only what cannot go on without its answer: with no token held, the waiting
				 *  requests reject with the supplier's own error and the next request asks again;
				 *  with a token still held (`expiring`) the requests go out with that one; after a
				 *  401 the 401 surfaces. */
				getToken: (request: AppleMusicTokenRequest) => string | Promise<string>;
				/** Who decides that the held token is still the one to use.
				 *
				 *  `'expiry'` (default): this client does, from the token's own `exp`. The supplier
				 *  is asked when no token is held, inside `tokenRefreshMarginMs` of `exp`, and after
				 *  a 401. Right for a supplier that SIGNS a token on demand.
				 *
				 *  `'supplier'`: the supplier does. It is asked again (`reason: 'recheck'`, or
				 *  `'expiring'` inside the margin) whatever `exp` says, at most once a minute. A
				 *  `recheck` is not waited for: the request that starts it goes out with the held
				 *  token, and the answer is held for the requests after it (a token revoked in
				 *  between costs one 401 and its renewal). An `expiring` ask is waited for, one call
				 *  shared by the requests that are waiting. A failed ask keeps the held token. Right
				 *  for a supplier that HANDS OUT a token it does not sign (a server endpoint, a
				 *  remote configuration, a store another part of the app renews): such a source can
				 *  replace or revoke a token long before its `exp`. */
				tokenFreshness?: 'expiry' | 'supplier' | undefined;
		  }
	);

export interface AppleMusicReadOptions {
	/** Overrides the client's storefront for this call. */
	storefront?: string | undefined;
	/** Overrides the client's language; `null` sends no `l=` at all. */
	language?: string | null | undefined;
	/** The queue lane of this call's requests (core's `RequestPriority`). Default `'normal'`;
	 *  anything else than the three is a `TypeError`. */
	priority?: RequestPriority | undefined;
	/** Skips the stored answer, fetches, and overwrites it on success. A failed refresh
	 *  throws and leaves the stored answer in place (under the client's
	 *  `staleOnError: 'reads-and-refresh'` it resolves with that answer instead). */
	refresh?: boolean | undefined;
	/** `false`: this call neither reads nor writes the cache and shares no request in flight.
	 *  `{ ttlMs }`: this call's own time to live, a finite number >= 0, for the read as well as
	 *  for the write: a stored answer older than `ttlMs` is fetched again, whatever lifetime it
	 *  was stored with, and the answer is stored for `ttlMs` (0: always fetched, not stored;
	 *  what was stored before stays). Anything else throws `RangeError` before any request. */
	cache?: false | { readonly ttlMs: number } | undefined;
	/** The logical call this read belongs to (core's `createQueueTicket`): within a priority,
	 *  the requests of the client are served by call, in the order the calls first queued, then
	 *  by arrival. Pass one ticket to the reads that make up one piece of work done in steps
	 *  (an album, then its tracks, then its artists) and they keep their place instead of going
	 *  to the back behind everything that started after the first. Default: a ticket of the
	 *  call's own, which every request of the call carries (pages, chunks, repeats). Anything
	 *  that is not a ticket is a `TypeError`. */
	ticket?: QueueTicket | undefined;
	/** This call's `maxQueueMs`, in place of the client's: a positive number or `false`, else
	 *  `RangeError` before any request. */
	maxQueueMs?: number | false | undefined;
}

export interface AppleMusicPageOptions {
	/** Entries per page: an integer >= 1, else `RangeError` before any request. Default and
	 *  ceiling are Apple's and differ per route (see the method); a value above the route's
	 *  ceiling answers 400 (`AppleMusicError`). */
	limit?: number | undefined;
	/** Entries to skip before the first one returned: an integer >= 0, else `RangeError`
	 *  before any request. Default 0. */
	offset?: number | undefined;
}

export interface AppleMusicCollectOptions extends AppleMusicReadOptions, AppleMusicPageOptions {
	/** Pages to read through `next`, the first included: an integer from 1 to
	 *  `APPLE_MUSIC_MAX_PAGES`, else `RangeError`. Default 1, the first page only: a catalog
	 *  anomaly must not turn one call into an unbounded crawl.
	 *
	 *  The walk ends early, with the `next` it did not follow in the result, at a `next` that
	 *  was already followed (a page pointing to itself, a cycle) and at one that is not a path
	 *  under `/v1/` of the client's own host: the developer token is never sent anywhere else.
	 *  Entries are returned as the pages list them, repeats included.
	 *
	 *  A follow-up request carries every query parameter of the first one that Apple's `next`
	 *  href does not name itself (`limit`, `sort`, `include`, `extend`, the language), each
	 *  once; `offset` always comes from `next`. `next` is known to drop `limit`. Whether it
	 *  keeps `sort` is unverified against the live API: re-sending it is what keeps the pages
	 *  of one ordering if it does not. */
	maxPages?: number | undefined;
}

export interface AppleMusicTracksOptions extends AppleMusicReadOptions {
	/** Pages to read at most, the first one (inside the album or playlist answer) included.
	 *  An integer from 1 to `APPLE_MUSIC_MAX_PAGES`, else `RangeError`. Default
	 *  `APPLE_MUSIC_DEFAULT_TRACK_PAGES`. A list the bound cuts comes back with `truncated: true`
	 *  and the `next` that was not followed; so does a walk that stopped at a `next` it had
	 *  already followed or one that leaves `/v1/` of the client's host (see
	 *  `AppleMusicCollectOptions.maxPages`). Entries are returned as the pages list them: a
	 *  song a playlist holds twice appears twice. */
	maxPages?: number | undefined;
}

export interface AppleMusicBatchOptions {
	/** Ids per request. Default `APPLE_MUSIC_DEFAULT_CHUNK_SIZES`; above the resource's entry
	 *  in `APPLE_MUSIC_ID_CAPS` the call throws `RangeError` before any request. */
	chunkSize?: number | undefined;
}

export type AppleMusicSearchType = 'artists' | 'albums' | 'songs' | 'playlists' | 'music-videos';

/** `limit`: Apple's default is 5; the maximum of 25 is per Apple documentation and is not
 *  enforced here. */
export interface AppleMusicSearchOptions extends AppleMusicReadOptions, AppleMusicPageOptions {
	/** Default: all five. */
	types?: readonly AppleMusicSearchType[] | undefined;
}

export interface AppleMusicSuggestionsOptions extends AppleMusicReadOptions {
	/** Default `['terms', 'topResults']`. `['topResults']` alone suppresses term completions. */
	kinds?: readonly ('terms' | 'topResults')[] | undefined;
	/** Resource types for `topResults`. Default: all five. */
	types?: readonly AppleMusicSearchType[] | undefined;
	/** 1..10. Above 10 the API answers 400 (code 40005); the client throws `RangeError` first. */
	limit?: number | undefined;
}

export type AppleMusicChartType = 'songs' | 'albums' | 'music-videos' | 'playlists';

export interface AppleMusicChartsOptions extends AppleMusicReadOptions, AppleMusicPageOptions {
	/** Required, not empty. There is no artist chart: `types=artists` answers 400. */
	types: readonly AppleMusicChartType[];
	/** A genre ID (not a name) from `getGenres` of the SAME storefront: a genre the
	 *  storefront does not carry answers 400. Genre ids are the same in every storefront, the
	 *  set a storefront carries is not — see `getGenres` for taking names from one storefront
	 *  and ids from another. */
	genre?: string | undefined;
	/** Default: Apple's own, `most-played` — popularity without momentum (old hits stay in
	 *  the top rows; a song's `releaseDate` is the only recency signal in the answer).
	 *  Observed against the live API: `daily-global-top` returns the same rows as
	 *  `most-played`, `most-recent` answers 400. */
	chart?: string | undefined;
	/** Rows per chart. Apple's default is 20. Observed against the live API, above what
	 *  Apple's documentation states: song and album charts answer up to 200; a chart narrowed
	 *  by `genre` is stable up to 100 and answers an intermittent 500 at 200. */
	limit?: number | undefined;
	/** Chart families added to the answer, each a field of the result only when named here:
	 *  `dailyGlobalTopCharts` ("Top 100: <country>" playlists) and `cityCharts` ("Top 25:
	 *  <city>" playlists). Default: neither. Per Apple documentation. */
	with?: readonly ('dailyGlobalTopCharts' | 'cityCharts')[] | undefined;
}

/** `artists` and `albums` are in use; the other names are per Apple documentation. */
export type AppleMusicSongRelationship = 'artists' | 'albums' | 'genres' | 'composers' | 'music-videos';

export interface AppleMusicSongOptions extends AppleMusicReadOptions {
	/** `['artists']` is the authoritative performer source; `['albums']` the reliable
	 *  song → album bridge. */
	include?: readonly AppleMusicSongRelationship[] | undefined;
	extend?: readonly ('audioVariants' | (string & {}))[] | undefined;
}

/** `tracks` and `artists` are in use; `genres` and `record-labels` are per Apple documentation. */
export type AppleMusicAlbumRelationship = 'tracks' | 'artists' | 'genres' | 'record-labels';

export interface AppleMusicAlbumOptions extends AppleMusicReadOptions {
	/** Sent exactly as listed: name `tracks` rather than relying on Apple's defaults. */
	include?: readonly AppleMusicAlbumRelationship[] | undefined;
	extend?: readonly ('editorialNotes' | (string & {}))[] | undefined;
}

/** As `include` values: per Apple documentation. */
export type AppleMusicArtistRelationship = 'albums' | 'songs' | 'music-videos' | 'playlists' | 'genres';

export interface AppleMusicArtistBatchOptions extends AppleMusicReadOptions, AppleMusicBatchOptions {
	include?: readonly AppleMusicArtistRelationship[] | undefined;
	/** `editorialArtwork` and `editorialVideo` need a Music User Token: with a developer
	 *  token they answer 400 or are silently ignored. */
	extend?: readonly string[] | undefined;
}

export interface AppleMusicArtistOptions extends AppleMusicReadOptions {
	views?: readonly AppleMusicArtistViewName[] | undefined;
	include?: readonly AppleMusicArtistRelationship[] | undefined;
	/** See `AppleMusicArtistBatchOptions.extend`. */
	extend?: readonly string[] | undefined;
}

export interface AppleMusicArtistRelationshipOptions extends AppleMusicCollectOptions {
	/** Undocumented by Apple but honoured on `albums` and `music-videos`. Without it a limited
	 *  page may miss the newest entries; sort client-side as well. With `maxPages` above 1 it
	 *  is sent again with every follow-up page (see `maxPages`). */
	sort?: '-releaseDate' | 'releaseDate' | undefined;
}

/** `tracks` is in use; `curator` is per Apple documentation. */
export type AppleMusicPlaylistRelationship = 'tracks' | 'curator';

export interface AppleMusicPlaylistOptions extends AppleMusicReadOptions {
	include?: readonly AppleMusicPlaylistRelationship[] | undefined;
	extend?: readonly string[] | undefined;
}

/** `albums` and `songs` are in use; `artists` and `genres` are per Apple documentation. */
export type AppleMusicMusicVideoRelationship = 'albums' | 'songs' | 'artists' | 'genres';

export interface AppleMusicMusicVideoOptions extends AppleMusicReadOptions {
	include?: readonly AppleMusicMusicVideoRelationship[] | undefined;
	extend?: readonly string[] | undefined;
}

/** A query value of the escape hatch. Lists are joined with commas. */
export type AppleMusicQueryValue = string | number | readonly string[] | undefined;

export interface AppleMusicRawRequestOptions extends AppleMusicReadOptions {
	/** Added to what the path carries; a name given here wins over the same name in the path. */
	query?: Readonly<Record<string, AppleMusicQueryValue>> | undefined;
}
