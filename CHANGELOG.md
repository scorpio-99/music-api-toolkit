# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `core`: typed errors, the `fetch` abstraction, timeout and retry helpers, the semaphore and the
  rate limiter, the `Cache` contract with an in-memory default, the `Logger` interface and the
  User-Agent helper.
- `wikimedia`: the shared request gate for every Wikimedia host, with the required User-Agent,
  concurrency lanes for the Action API, REST and metrics endpoints, and back-off on 429/503.
- `wikidata`: item lookup by external id, sitelinks, labels, claims and genres.
- `musicbrainz`: artist ids by URL and the URL relations of an artist, at one request a second.
- `identity`: the id-first bridge from an Apple Music artist id to the Wikidata item, the
  MusicBrainz id and the Wikipedia article titles, with an opt-in guarded name match and
  same-name clean-up for search results.
- `wikipedia`: biography extracts with attribution data, pageviews per article and summed across
  language editions, and a pageview spike measure.
- `apple-music`: a catalog client that needs only a developer token (search, charts, artists,
  albums, songs, playlists, music videos, genres, storefronts, previews), and developer-token
  signing with WebCrypto.
- `ticketmaster`: a Discovery API client for events, attractions and venues, with attraction
  resolve by MusicBrainz id behind a same-name guard, upsell collapse, and quota and throttle
  handling.
- Documentation for every module in `docs/` and runnable scripts in `examples/`.

### Changed

Nothing has been released yet; these entries record what changed against earlier states of the
repository.

- All modules: an invalid factory configuration throws `ConfigError`; an invalid call argument
  throws `TypeError` or `RangeError`. Error constructors are `(message, options)`. TTL overrides
  are one `ttl` object whose fields end in `Ms`. Request priorities are `'high' | 'normal' | 'low'`.
  `refresh: true` goes to the network and a failed refresh surfaces; a stored miss never answers a
  failure.
- `core`: `staleIfError(error, ageMs, value)` is asked on every read a stored copy would answer
  because of a failure, and `null` never answers one; `neverStale`; `maxStaleMs` defaults to 30
  days; `httpRetryDelay` does not retry a `Retry-After` above the cap (`retryAfterExceeds`);
  `NetworkError.cause` is a redacted summary; `redactText`; `BackoffOptions.random`;
  `DEFAULT_BACKOFF_MAX_MS`, `MAX_TIMER_MS`; `RateLimiter.block` keeps the longer block; the
  published types use `PlatformAbortSignal` / `AbortSignalLike` and need no platform types.
- `wikimedia`: `limits.requestsPerSecond` (default 4) is shared by all lanes; `maxCooldownMs`
  (default 300 000) bounds the pause one throttle answer can start; HTTP 503 is a
  `RateLimitError`; the slow-request pause also follows a timeout or a late network failure;
  priority `'low'`.
- `wikidata`: `ttlMs` is replaced by `ttl.readsMs`; reads take `refresh`; a failed read always
  rejects.
- `musicbrainz`: `maxCooldownWaitMs` (default 10 000): a `Retry-After` pause above it rejects
  calls unsent, for at most 5 minutes.
- `identity`: `IdentityTtlConfig`; `refresh` on `IdentityReadOptions`; a failed lookup answered
  from a stored complete result is flagged `stale` on `ArtistLinksResult`; the name-match verdict
  is stored per folded name.
- `wikipedia`: `ttl` fields `biographyMs`, `biographyMissMs`, `pageviewsMonthlyMs`,
  `pageviewsDailyMs`; types `WikipediaTtlConfig`, `WikipediaRequestPriority`,
  `WikipediaPageviewAccess`, `WikipediaPageviewAgent`; `minLengthAfterSentenceTrim` defaults to
  122; reads never answer a failure from a stored copy; `measurePageviewSpike` returns `null`
  without a full baseline; `attribution.truncated` is `true` for an intro-only extract.
- `apple-music`: `AppleMusicTtlConfig` fields end in `Ms`; `tokenTimeoutMs`; the `'expiring'`
  token ask is paced to once per 60 seconds; `getPlaylistTracks`; `AppleMusicNested`,
  `AppleMusicArtistViewResources`; `AppleMusicArtworkSize.crop`; a relationship or view 404
  without code 40403 is an empty page; a `Retry-After` above `retry.maxDelayMs` is not retried;
  `request()` keeps its own cache entries.
- `ticketmaster`: `TicketmasterConfig` is renamed `TicketmasterClientConfig`; `ttl` fields
  `eventsMs`, `eventMs`, `searchMs`, `attractionCandidatesMs`, `attractionMissMs`,
  `emptyArtistEventsMs`, `venuesMs`; an Event Content lifetime or `staleIfErrorMs` above 24 hours
  is a `ConfigError`; reserved `extra` parameters are a `TypeError`, a bad geo circle a
  `RangeError`; a 429 is classified as `TicketmasterQuotaError` from the rate-limit headers too;
  `truncated` is reported on the keyword fallback; the three `Ticketmaster…ErrorOptions` types
  are exported.
