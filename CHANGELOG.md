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
