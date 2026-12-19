# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, a minor release
(0.x → 0.y) may contain breaking changes and a patch release (0.x.y → 0.x.z) never does; every
breaking change is listed here with its replacement. What the promise covers is in the README's
[Stability](https://github.com/scorpio-99/music-api-toolkit/blob/main/README.md#stability)
section.

## [Unreleased]

## [0.1.0] - 2026-12-19

The first release. Nothing was published before it, so this entry lists what the package contains.

### Added

- Eight modules, each a subpath export (`music-api-toolkit/<module>`), as ESM and CommonJS with
  type declarations. The root entry re-exports the seven provider modules and the part of `core`
  a caller of their clients names. No runtime dependency; the declarations need neither the DOM
  lib nor Node's types.
- `core`: the error classes (`MusicApiError` and `ConfigError`, `HttpError`, `RateLimitError`,
  `TimeoutError`, `NetworkError`, `ParseError`, `StalledError`) with guards that work across two
  copies of the package (`isMusicApiError`, `isHttpError(value, status?)`, …); the `Cache`
  contract, the size- and age-bounded in-memory default (`createMemoryCache`) and the
  `staleOnError` rule (`StaleOnError`, `StaleAnswerEvent`); values stored in a cache are
  deep-frozen; the `Logger` interface; queue tickets (`createQueueTicket`); the User-Agent helper.
  On `music-api-toolkit/core` only: the building blocks for another client (`requestJson`,
  back-off and `Retry-After` arithmetic, redaction, the semaphore and the rate limiter with
  call-ordered queues and queue deadlines, the shared throttle, the stall breaker, the stale
  wrapper, `assertBaseUrl`, `assertUserAgent`).
- `wikimedia`: the one request gate for every Wikimedia host: a validated User-Agent sent as
  `User-Agent` and `Api-User-Agent`; concurrency lanes for the Action API (1), the REST endpoints
  (2) and the metrics endpoints (1); per-second and per-minute budgets; an optional ceiling across
  the lanes; a client-wide pause on 429 and 503 that honours `Retry-After`; the slow-request pause
  on the Action lane; bounded queue waits (`maxQueueMs`) and a stall breaker; the Wikipedia
  edition helpers (`wikipediaEditionSubdomain`, `wikipediaEditionLanguage`).
- `wikidata`: item lookup by external id, entity search, sitelinks, labels, claims and genres,
  batched by 50 ids, with the claim helpers and a per-read `staleOnError`.
- `musicbrainz`: artist ids by URL and the URL relations of an artist, one request at a time and
  at most one a second, with a shared pause for the `Retry-After` of a declined request.
- `identity`: the id-first bridge from an Apple Music artist id to the Wikidata item, the
  MusicBrainz id and the Wikipedia article titles, with selectable MusicBrainz modes, an opt-in
  guarded name match, the last complete result as a flagged stale answer for a failed lookup,
  article titles for an item id (`getEntityArticleTitles`), the sitelinks of many stored item ids
  read ahead in requests of 50 into the entries the title lookups read
  (`prefetchEntityArticleTitles`, a failed chunk reported in `failed` without holding back the
  others), and same-name clean-up for search results (`disambiguateIdentitySameNameWith`).
- `wikipedia`: biography extracts with attribution data and opt-in clean-up presets
  (`WIKIPEDIA_EN_BIOGRAPHY_CLEANUP`, `WIKIPEDIA_DE_BIOGRAPHY_CLEANUP`); pageviews per article and
  summed across language editions, stored as series or as totals; a pageview spike measure.
- `apple-music`: a catalog client that needs only a developer token (search and suggestions,
  charts, artists and their views, albums, songs, playlists, music videos, genres, storefronts,
  previews); batching and paging; token renewal through `getToken`; one client-wide pause on 429
  and 503 that honours `Retry-After`; bounded queue waits and a stall breaker; lists that tell a
  missing parent from an empty list (`AppleMusicRelationshipPage.missing`); developer-token
  signing with WebCrypto, with times in milliseconds (`expiresInMs`, `issuedAtMs`).
- `ticketmaster`: a Discovery API client for events, attractions and venues; attraction resolve by
  MusicBrainz id behind a same-name guard; a guarded keyword fallback; upsell collapse; day quota
  and per-second throttle handling with one client-wide pause; bounded queue waits and a stall
  breaker; an image picker; a 24-hour ceiling on the lifetime of stored Event Content.
- Conventions shared by the modules: an invalid factory configuration throws `ConfigError`, an
  invalid call argument `TypeError` or `RangeError`, and an unknown option is refused; every
  duration and instant is in milliseconds and named `…Ms`; TTL overrides are one `ttl` object;
  request priorities are `'high' | 'normal' | 'low'`; `cache: false` stores nothing;
  `refresh: true` goes to the network; `staleOnError: 'never' | 'reads' | 'reads-and-refresh'`
  decides whether an older stored copy may answer a failed read; a thrown error is never cached and
  a stored miss never answers a failure; results are read-only.
- Documentation for every module in `docs/`, each page ending with a list of the module's exports,
  and runnable scripts in `examples/`.

[Unreleased]: https://github.com/scorpio-99/music-api-toolkit/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/scorpio-99/music-api-toolkit/releases/tag/v0.1.0
