# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - Unreleased

The first version. Nothing has been published before it, so there is no earlier state to compare
against: this entry lists what the package contains.

### Added

- Eight modules, each a subpath export (`music-api-toolkit/<module>`) and all re-exported from the
  root entry, as ESM and CommonJS with type declarations. No runtime dependency; the declarations
  need neither the DOM lib nor Node's types.
- `core`: the typed errors (`MusicApiError` and its subclasses `ConfigError`, `HttpError`,
  `RateLimitError`, `NetworkError`, `TimeoutError`, `ParseError`), the `fetch` abstraction
  (`FetchLike`, `requestJson`), timeout, retry and back-off helpers, the semaphore and the rate
  limiter, the `Cache` contract with an in-memory default (`createMemoryCache`), the shared
  `staleOnError` rule (`StaleOnError`, `wrapWithStaleOnError`), the `Logger`
  interface, redaction of secrets in messages, and the User-Agent helper.
- `wikimedia`: the one request gate for every Wikimedia host: a validated User-Agent, concurrency
  lanes for the Action API, the REST endpoints and the metrics endpoints, shared per-second and
  per-minute budgets (each can be switched off with `false`), an optional ceiling across the lanes
  (`limits.maxConcurrent`), request priorities, and a pause on 429/503.
- `wikidata`: item lookup by external id, entity search, sitelinks, labels, claims and genres, with
  the claim helpers and the table of Wikipedia editions.
- `musicbrainz`: artist ids by URL and the URL relations of an artist, one request at a time.
- `identity`: the id-first bridge from an Apple Music artist id to the Wikidata item, the
  MusicBrainz id and the Wikipedia article titles, with selectable MusicBrainz routes, an opt-in
  guarded name match, a stale answer for a failed lookup, article titles for an item id held without
  an Apple id, and same-name clean-up for search results.
- `wikipedia`: biography extracts with attribution data and configurable clean-up rules, pageviews
  per article and summed across language editions (stored as series or as totals,
  `pageviews.totalStore`), and a pageview spike measure with a configurable lead-in.
- `apple-music`: a catalog client that needs only a developer token (search and suggestions,
  charts, artists and their views, albums, songs, playlists, music videos, genres, storefronts,
  previews), batching and paging, token renewal through `getToken` by expiry or by the supplier's
  word (`tokenFreshness`), a choice for a `Retry-After` above the retry ceiling
  (`retry.onLongRetryAfter`), lists that tell a missing parent from an empty list (`missing`), and
  developer-token signing with WebCrypto.
- `ticketmaster`: a Discovery API client for events, attractions and venues, with attraction
  resolve by MusicBrainz id behind a same-name guard, a keyword fallback with a configurable page size,
  upsell collapse, quota and throttle handling, per-call retry bounds, an image picker with an
  explicit out-of-band rule, and a 24-hour ceiling on the lifetime of stored event data.
- Conventions shared by the modules: an invalid factory configuration throws `ConfigError`; TTL
  overrides are one `ttl` object whose fields end in `Ms`; request priorities are
  `'high' | 'normal' | 'low'`; `cache: false` stores nothing; `refresh: true` goes to the network;
  `staleOnError: 'never' | 'reads' | 'reads-and-refresh'` on every caching client decides whether
  an older stored copy may answer a failed read or a failed refresh; a thrown error is never
  cached and a stored miss never answers a failure.
- Documentation for every module in `docs/`, each page ending with a reference of the module's
  exports, and runnable scripts in `examples/`.
