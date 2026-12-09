# musicbrainz

```ts
import { createMusicBrainzClient } from 'music-api-toolkit/musicbrainz';
```

A deliberately small MusicBrainz client: the two lookups the [identity bridge](identity.md) needs
to get from a streaming URL to a MusicBrainz artist id (MBID) and from there to a Wikidata item.
There is no generic request and no search: the client reads artist ids and URL relations, which
are part of the service's CC0 core data, and nothing else.

`ConfigError`, `RateLimitError`, `HttpError`, `TimeoutError`, `NetworkError`, `ParseError` and the
types `FetchLike`, `Logger` and `UserAgentParts` are exported by `music-api-toolkit/core` (and by
the root entry), see [core](core.md).

## Usage

```ts
import { createMusicBrainzClient, wikidataIdFromMusicBrainzRelations } from 'music-api-toolkit/musicbrainz';

const musicbrainz = createMusicBrainzClient({
  userAgent: { name: 'my-app', version: '1.0.0', contact: 'https://example.org/contact' },
  maxCooldownWaitMs: 5_000, // optional: how long a call waits for a pause the service asked for
});

// Which MusicBrainz artist has this Apple Music URL among its relations?
const [mbid] = await musicbrainz.findArtistIdsByUrls(
  ['https://music.apple.com/us/artist/1000000001', 'https://music.apple.com/gb/artist/1000000001'],
  { priority: 'high', timeoutMs: 4_000 }, // optional, per call
);

if (mbid !== undefined) {
  const relations = await musicbrainz.getArtistUrlRelations(mbid);
  console.log(mbid, relations === null ? null : wikidataIdFromMusicBrainzRelations(relations));
}
```

MusicBrainz stores an artist's Apple Music URL in the form of the artist's home storefront, so a
lookup has to ask for every form it may have been entered under. The identity bridge does this for
you (`appleStorefronts`).

**Create one client per process.** The queue and the spacing belong to the client instance; two
instances send two requests a second.

## Configuration

`createMusicBrainzClient(config)` takes a `MusicBrainzClientConfig`:

| Option              | Default          | Meaning                                                                                                                                                                                                    |
| ------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `userAgent`         | required         | `name/version (contact)` as a string, or `{ name, version, contact }` (`UserAgentParts`). `ConfigError` without a compliant one.                                                                           |
| `fetch`             | platform `fetch` | Any `FetchLike`. `ConfigError` when the runtime has none.                                                                                                                                                  |
| `logger`            | silent           | A `Logger` (`{ debug, warn }`). A logger that throws or rejects never fails a lookup.                                                                                                                      |
| `minIntervalMs`     | `1100`           | Start-to-start spacing of all requests of this client. A value under `1000` is refused with `ConfigError`. The gap actually kept is a few milliseconds longer (the [core](core.md) rate limiter's margin). |
| `timeoutMs`         | `6000`           | Budget of one request, headers and body. A positive number. The service answers fast or, in a bad hour, not at all.                                                                                        |
| `maxCooldownWaitMs` | `10000`          | How long a call waits for a pause the service asked for with `Retry-After`. A longer pause rejects calls unsent (see below). A non-negative number; `0` never waits.                                       |

A configuration that is not an object and an option name the client does not know throw
`ConfigError` as well.

The client has no cache of its own; every call is a request. The identity bridge caches what it
reads through it.

Both methods take the optional `MusicBrainzReadOptions`:

| Option      | Default      | Meaning                                                                                                                                                                                                                                                                                                             |
| ----------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `priority`  | `'normal'`   | A `MusicBrainzRequestPriority`: `'high' \| 'normal' \| 'low'`. When the client is free, the next turn goes to the oldest waiter of the highest priority. The request in flight is never pre-empted, and a `'low'` call can wait for as long as higher ones keep arriving. Any other value rejects with `TypeError`. |
| `timeoutMs` | the client's | Overrides the client's `timeoutMs` for this request. A value that is not a positive finite number rejects with `RangeError`.                                                                                                                                                                                        |

## Methods

| Method                                  | Returns                                  | Notes                                                                                                                                                                                                    |
| --------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `findArtistIdsByUrls(urls, options?)`   | `string[]`                               | Artist ids related to any of the URLs, in one batched lookup, de-duplicated, in the order of `urls`. `[]` = none stored (HTTP 404 included), or an empty `urls` (no request). At most 100 URLs per call. |
| `getArtistUrlRelations(mbid, options?)` | `MusicBrainzArtistUrlRelation[] \| null` | `{ type, url, ended }` per relation; `type` is the relation type (`wikidata`, `streaming`, `official homepage`, …). `null` = no such artist.                                                             |

Helpers:

| Helper                                          | Does                                                                                                                                     |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `isMusicBrainzId(value)`                        | Whether the value is a UUID, in either letter case.                                                                                      |
| `wikidataIdFromMusicBrainzRelations(relations)` | The Wikidata item id of the first `wikidata` relation that has not ended, or `null`. The relation type decides, not the look of the URL. |

## Behaviour and the provider rule behind it

- **One request a second.** MusicBrainz requires that a client application never makes more than
  one call per second; above that rate every request from the address is declined with HTTP 503.
  One client instance sends strictly one request at a time, 1 100 ms apart by default, through one
  queue, and refuses a spacing under 1 000 ms. The count is per instance: a second client, another
  process, or other devices behind the same address add to the rate the service sees, and the
  library cannot see them.
- **No retry.** A failed turn is not repeated, and there is no `retry` option: every caller behind
  it would wait on a host that just failed to answer. A caller that wants a second attempt makes a
  second call.
- **503 and 429 pause the queue.** Both are reported as `RateLimitError`, with `retryAfterMs`
  when the answer named a `Retry-After`. That figure starts a pause, and no request is sent
  before it is over. A pause of up to `maxCooldownWaitMs` (10 seconds by default) is waited out
  by the next call. While a longer one is in force nothing is queued and nothing is sent: every
  call rejects at once with `RateLimitError`, `retryAfterMs` being what is left of the pause and
  `status` the one that started it. One answer starts a pause of at most 5 minutes, so a mistaken
  header cannot close the client for good. An answer without a usable `Retry-After` starts no
  pause.
- **User-Agent.** MusicBrainz asks for `Application name/version ( contact )`. The factory refuses
  to create a client without one. The string is sent as `User-Agent`, which a browser does not let
  a page set: there the service sees the browser's own string instead of yours. Prefer calling
  MusicBrainz from a server or a native app.
- **Only checked ids leave the client.** Returned ids are well-formed UUIDs, lower-cased. `mbid`
  arguments are validated before they become a path segment.

Because of the pacing, do not call this client once per row of a list. The identity bridge
exposes it only through opt-in modes for that reason.

## Errors

| Error                                        | When                                                                                                                                                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ConfigError`                                | From the factory: a configuration that is not an object, an unknown option, no compliant User-Agent, no `fetch` in the runtime, `minIntervalMs` under 1 000, a non-positive `timeoutMs`, a negative `maxCooldownWaitMs`. |
| `TypeError`                                  | `urls` is not an array of non-empty strings; `mbid` is not a UUID; `options` is not an object; an unknown `priority`. Before anything is queued.                                                                         |
| `RangeError`                                 | More than 100 URLs in one lookup; a per-call `timeoutMs` that is not a positive finite number.                                                                                                                           |
| `RateLimitError`                             | HTTP 503 or 429; and, without a request, any call while a pause longer than `maxCooldownWaitMs` is in force.                                                                                                             |
| `HttpError`                                  | Any other non-ok status except 404.                                                                                                                                                                                      |
| `TimeoutError`, `NetworkError`, `ParseError` | No answer in time, a failed connection, an ok answer that is not JSON.                                                                                                                                                   |

Every message this module raises itself starts with `musicbrainz:`.

## Unverified against the live API

- The cap of 100 `resource` parameters on one URL lookup is taken from the MusicBrainz
  documentation and was not checked against the live service. The identity bridge sends 18 with
  its default storefront list (one URL per configured storefront plus the iTunes form).

## Terms

The provider's rules are in the [MusicBrainz API](https://musicbrainz.org/doc/MusicBrainz_API)
documentation and its [rate limiting](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting)
page. As read on 2026-12-09 they say:

- "All users of the API must ensure that each of their client applications never make more than
  ONE call per second." Above about one request a second per IP address, all requests are
  declined (HTTP 503).
- The User-Agent has the form `Application name/<version> ( contact-url-or-email )`.
- "Non-commercial use of this web service is free; please see our commercial plans or contact us
  if you would like to use this service commercially." See the
  [MetaBrainz supporter tiers](https://metabrainz.org/supporters/account-type).
- Core data (artist MBIDs, URL relations) is CC0. Supplementary data is CC BY-NC-SA 3.0; this
  library does not expose it.

This library is not affiliated with, endorsed or sponsored by the MetaBrainz Foundation.
MusicBrainz is a trademark of its owner.

## Exports

Everything `music-api-toolkit/musicbrainz` exports (the root entry re-exports the same names).

### Factory

- `createMusicBrainzClient`: `(config: MusicBrainzClientConfig) => MusicBrainzClient`.

### Client type

- `MusicBrainzClient`: the object the factory returns: `findArtistIdsByUrls`, `getArtistUrlRelations`.

### Config and option types

- `MusicBrainzClientConfig`: the factory's options (`userAgent`, `fetch`, `logger`, `minIntervalMs`, `timeoutMs`, `maxCooldownWaitMs`).
- `MusicBrainzReadOptions`: per-call options: `priority`, `timeoutMs`.
- `MusicBrainzRequestPriority`: `'high' | 'normal' | 'low'`.

### Result types

- `MusicBrainzArtistUrlRelation`: `{ type, url, ended }`, one URL relation of an artist.

### Helpers

- `isMusicBrainzId`: type guard for a MusicBrainz id (a UUID, either letter case).
- `wikidataIdFromMusicBrainzRelations`: the Wikidata item id among an artist's URL relations, or `null`.
