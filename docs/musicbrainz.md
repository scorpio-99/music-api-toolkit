# musicbrainz

```ts
import { createMusicBrainzClient } from 'music-api-toolkit/musicbrainz';
```

A small MusicBrainz client: the two lookups the [identity bridge](identity.md) needs to get from a
streaming URL to a MusicBrainz artist id (MBID) and from there to a Wikidata item. There is no
generic request and no search: the client reads artist ids and URL relations, which are part of
the service's CC0 core data, and nothing else.

The names this page uses from core (errors and their guards, `Cache`, `Logger`, `RequestPriority`,
`QueueTicket`, `StaleAnswerEvent`, …) are documented in [core.md](core.md); the root entry exports
them too.

Contents:

- [Usage](#usage)
- [Configuration](#configuration)
- [Methods](#methods)
- [Behaviour and the provider rule behind it](#behaviour-and-the-provider-rule-behind-it)
- [Errors](#errors)
- [Known limitations](#known-limitations)
- [Unverified against the live API](#unverified-against-the-live-api)
- [Terms](#terms)
- [Exports](#exports)

## Usage

```ts
import { createMusicBrainzClient, wikidataIdFromMusicBrainzRelations } from 'music-api-toolkit/musicbrainz';

const musicBrainz = createMusicBrainzClient({
  userAgent: { name: 'my-app', version: '1.0.0', contact: 'https://example.org/contact' },
  throttle: { maxWaitMs: 5_000 }, // optional: the longest a call waits for a requested pause
});

// Which MusicBrainz artist has this Apple Music URL among its relations?
const [mbid] = await musicBrainz.findArtistIdsByUrls(
  ['https://music.apple.com/us/artist/1000000001', 'https://music.apple.com/gb/artist/1000000001'],
  { priority: 'high', timeoutMs: 4_000 }, // optional, per call
);

if (mbid !== undefined) {
  const relations = await musicBrainz.getArtistUrlRelations(mbid);
  console.log(mbid, relations === null ? null : wikidataIdFromMusicBrainzRelations(relations));
}
```

MusicBrainz stores an artist's Apple Music URL in the form of the storefront it was entered under,
usually the artist's home storefront, so a lookup has to ask for every form it may have been
entered under. The identity bridge does this for you (`appleStorefronts`).

**Create one client per process.** The queue and the spacing belong to the client instance; two
instances send two requests a second.

## Configuration

`createMusicBrainzClient(config)` takes a `MusicBrainzClientConfig`:

| Option          | Default                              | Meaning                                                                                                       |
| --------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `userAgent`     | required                             | `name/version (contact)` as a string, or `UserAgentParts` (`{ name, version, contact }`).                     |
| `fetch`         | platform `fetch`                     | Any `FetchLike`, looked up when the factory runs.                                                             |
| `logger`        | silent                               | A `Logger`. A logger that throws or rejects never fails a lookup.                                             |
| `minIntervalMs` | `1100`                               | Start-to-start spacing of all requests of this client. A value under `1000` is refused.                       |
| `timeoutMs`     | `6000`                               | Budget of one request, headers and body, from the moment it is sent. The wait for its turn is not part of it. |
| `maxQueueMs`    | `false`                              | The longest a lookup waits for its turn before it is sent; `false`: no bound. Each lookup may set its own.    |
| `stallBreaker`  | `{ failures: 2, cooldownMs: 10000 }` | `StallBreakerOptions`; `false` switches it off.                                                               |
| `throttle`      | see below                            | `Pick<ThrottleOptions, 'maxPauseMs' \| 'maxWaitMs'>`: the pause the service asks for.                         |

`throttle`:

| Field        | Default  | Meaning                                                                                                        |
| ------------ | -------- | -------------------------------------------------------------------------------------------------------------- |
| `maxWaitMs`  | `10000`  | How long a call waits for a pause the service asked for. A longer pause refuses calls unsent. `0` never waits. |
| `maxPauseMs` | `300000` | The longest pause one answer can start, whatever its `Retry-After` says. A positive number.                    |

The gap kept by `minIntervalMs` is a few milliseconds longer than configured (core's rate limiter
adds a margin against coarse clocks and early timers), so the floor of 1,000 is safe to configure.

The factory throws `ConfigError` (`provider: 'musicbrainz'`, message prefixed `musicbrainz:`) for a
configuration that is not an object, an option name it does not know (also inside `throttle` and
`stallBreaker`), no compliant User-Agent, no `fetch` in the runtime, `null` for any option (leave it
out for the default), a `logger` that is not an object, `minIntervalMs` under 1,000, a non-positive
`timeoutMs` or `throttle.maxPauseMs`, a negative `throttle.maxWaitMs`, a `maxQueueMs` that is
neither a positive number nor `false`, and invalid `stallBreaker` fields.

The client has no cache of its own; every call that does not join one in flight is a request. The
identity bridge caches what it reads through it.

Both methods take the optional `MusicBrainzReadOptions`:

| Option       | Default      | Meaning                                                                          |
| ------------ | ------------ | -------------------------------------------------------------------------------- |
| `priority`   | `'normal'`   | A `RequestPriority` (`'high' \| 'normal' \| 'low'`).                             |
| `timeoutMs`  | the client's | Overrides the client's `timeoutMs` for this request. A positive number.          |
| `ticket`     | none         | A `QueueTicket` from `createQueueTicket()`: the call this lookup belongs to.     |
| `maxQueueMs` | the client's | Overrides the client's `maxQueueMs`: a positive number, or `false` for no bound. |

The client sends one request at a time. When it is free, the next turn goes to a waiter of the
highest priority; within a priority, lookups are served in the order of their call (the first time
the queue saw the ticket), then in the order they arrived. A priority passed over for 10 seconds
gets the next turn (core's ageing). The request in flight is never pre-empted. Pass the ticket of
a larger call (the identity bridge passes one per resolve) and its lookups keep that call's place.

## Methods

| Method                                  | Resolves                                          | Notes                                                                                    |
| --------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `findArtistIdsByUrls(urls, options?)`   | `readonly string[]`                               | Artist ids related to any of the URLs, in one batched lookup. At most 100 URLs per call. |
| `getArtistUrlRelations(mbid, options?)` | `readonly MusicBrainzArtistUrlRelation[] \| null` | `{ type, url, ended }` per relation. `null` = no such artist.                            |

- `findArtistIdsByUrls` answers the ids de-duplicated, lower-cased, in the order of `urls`. `[]`
  means the service stores none of the URLs (HTTP 404 included); an empty `urls` answers `[]`
  without a request.
- `getArtistUrlRelations` takes a UUID; `type` is the relation type (`wikidata`, `streaming`,
  `official homepage`, …) and `ended` is `true` when the relation has an end date or is marked
  ended. Relations without a type or a target are skipped.
- A lookup identical to one in flight (the same request URL) joins it and shares its answer; the
  options of the lookup that started it apply.
- The results are typed `readonly`; the client keeps no copy of them.

Helpers:

| Helper                                          | Does                                                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `isMusicBrainzId(value)`                        | Whether the value is a UUID, in either letter case.                                                                             |
| `wikidataIdFromMusicBrainzRelations(relations)` | The item id of the first `wikidata` relation that has not ended, or `null`. The relation type decides, not the look of the URL. |

## Behaviour and the provider rule behind it

The provider rules quoted here are the ones linked under [Terms](#terms).

**One call a second.** MusicBrainz requires that each client application never makes more than
one call per second; above about one request a second per IP address, all requests are declined
with HTTP 503.

- One client instance sends one request at a time, 1,100 ms apart by default, through one queue,
  and refuses a spacing under 1,000 ms.
- The count is per instance: a second client, another process, or other devices behind the same
  address add to the rate the service sees, and the library cannot see them.
- Because of the pacing, do not call this client once per row of a list. The identity bridge uses
  it only in opt-in modes for that reason.

**No retry.** A failed turn is not repeated, and there is no `retry` option: every caller behind
it would wait on a host that just failed to answer. A caller that wants a second attempt makes a
second call.

**503 and 429 pause the queue.** Both reject with `RateLimitError`, with `retryAfterMs` when the
answer named a `Retry-After`.

- That figure starts a pause, measured on a monotonic clock, and no request is sent before it is
  over. An answer without a usable `Retry-After` starts no pause: the next request waits for its
  spacing only.
- A pause of up to `throttle.maxWaitMs` (10 seconds) is waited out by the next call. While a
  longer one is in force nothing is queued and nothing is sent: every call rejects at once with
  `RateLimitError`, `retryAfterMs` being what is left of the pause and `status` the one that
  started it.
- One answer starts a pause of at most `throttle.maxPauseMs` (5 minutes), so a mistaken header
  cannot close the client for good.

**Stalls.** After `stallBreaker.failures` (2) requests in a row timed out or lost their
connection, every lookup is refused with `StalledError` for `stallBreaker.cooldownMs`
(10 seconds), without a request. Afterwards the next lookup is sent; if it stalls too, the breaker
closes the client again at once. Without it, ten lookups queued behind a service that accepts and
never answers fail one timeout apart, a minute after the first.

**Queue bound.** `maxQueueMs` bounds the time a lookup waits for its turn (the spacing, the
request before it, a pause). A lookup not sent by then is taken out of the queue and rejects with
`TimeoutError` (`queued: true`).

**User-Agent.** MusicBrainz asks for `Application name/<version> ( contact-url-or-email )`. The
factory refuses to create a client without a string of that form. It is sent as `User-Agent`,
which a browser does not let a page set: from a browser page the service sees the browser's own
string instead of yours, so the requirement cannot be met there, and the client sends anyway
without a warning. Call MusicBrainz from a server or a native app.

**Only checked ids leave the client.** Returned ids are well-formed UUIDs, lower-cased; ids in an
answer that are not UUIDs are dropped. `mbid` arguments are validated before they become a path
segment.

## Errors

| Error            | When                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ConfigError`    | From the factory, see [Configuration](#configuration).                                                                                                                         |
| `TypeError`      | Before anything is queued: `urls` not an array of non-empty, well-formed strings, `mbid` not a UUID, options not an object, an unknown `priority`, a `ticket` that is not one. |
| `RangeError`     | More than 100 URLs in one lookup; a per-call `timeoutMs` or `maxQueueMs` out of range.                                                                                         |
| `RateLimitError` | HTTP 503 or 429; and, without a request, any call while a pause longer than `throttle.maxWaitMs` is in force.                                                                  |
| `StalledError`   | The stall breaker is open; nothing was sent. `retryAfterMs`: what is left of the cool-down.                                                                                    |
| `TimeoutError`   | No complete answer within `timeoutMs` (`queued: false`), or not sent within `maxQueueMs` (`queued: true`).                                                                     |
| `HttpError`      | Any other non-ok status except 404.                                                                                                                                            |
| `NetworkError`   | A failed connection.                                                                                                                                                           |
| `ParseError`     | An ok answer whose body is not JSON, or not the document asked for: a URL lookup without a URL entry, an artist answer without an artist id.                                   |

Use the guards (`isRateLimitError`, `isStalledError`, …) rather than `instanceof`, which holds
within one copy of the package only. Every message this module raises itself starts with
`musicbrainz:`.

## Known limitations

- One lookup a second per client instance: the bridge's MusicBrainz route is slow on a cold
  start.
- No request is re-sent, and nothing is cached by this client.
- From a browser page the User-Agent cannot be sent (see above).
- There is no cancellation (`signal`) option.

## Unverified against the live API

- The cap of 100 `resource` parameters on one URL lookup is taken from the MusicBrainz
  documentation and was not checked against the live service. The identity bridge sends 18 with
  its default storefront list (one URL per configured storefront plus the iTunes form).
- That the URL lookup answers `{ urls: […] }` for several resources and the bare URL entry for
  one; the client reads both.
- Whether an artist without URL relations is answered with an empty `relations` list or without
  one; the client reads both as `[]`.

## Terms

As read on 2026-12-09 from the documents linked below. This is a summary, not legal advice, and
nothing here says that a particular use is permitted.

The documents: the [MusicBrainz API](https://musicbrainz.org/doc/MusicBrainz_API) documentation,
its [rate limiting](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting) page and the
[MetaBrainz supporter tiers](https://metabrainz.org/supporters/account-type).

- "All users of the API must ensure that each of their client applications never make more than
  ONE call per second." Above about one request a second per IP address, all requests are
  declined (HTTP 503).
- The User-Agent has the form `Application name/<version> ( contact-url-or-email )`.
- "Non-commercial use of this web service is free; please see our commercial plans or contact us
  if you would like to use this service commercially."
- Core data (artist MBIDs, URL relations) is
  [CC0](https://creativecommons.org/publicdomain/zero/1.0/). Supplementary data is CC BY-NC-SA
  3.0; this library does not expose it.

You are bound by these documents as they stand when you use the service; read them yourself.

This library is unofficial: it is not affiliated with, endorsed or sponsored by the MetaBrainz
Foundation. MusicBrainz is a trademark of its respective owner. Other names are trademarks of
their respective owners.

## Exports

Everything `music-api-toolkit/musicbrainz` exports (the root entry re-exports the same names).

### Factory

- `createMusicBrainzClient`: `(config: MusicBrainzClientConfig) => MusicBrainzClient`.

### Client type

- `MusicBrainzClient`: the object the factory returns: `findArtistIdsByUrls`,
  `getArtistUrlRelations`.

### Config and option types

- `MusicBrainzClientConfig`: the factory's options (`userAgent`, `fetch`, `logger`, `minIntervalMs`,
  `timeoutMs`, `maxQueueMs`, `stallBreaker`, `throttle`).
- `MusicBrainzReadOptions`: per-call options: `priority`, `timeoutMs`, `ticket`, `maxQueueMs`.

### Result types

- `MusicBrainzArtistUrlRelation`: `{ type, url, ended }`, one URL relation of an artist.

### Helpers

- `isMusicBrainzId`: type guard for a MusicBrainz id (a UUID, either letter case).
- `wikidataIdFromMusicBrainzRelations`: the Wikidata item id among an artist's URL relations, or
  `null`.
