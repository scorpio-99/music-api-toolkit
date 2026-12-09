# musicbrainz

```ts
import { createMusicBrainzClient } from 'music-api-toolkit/musicbrainz';
```

A deliberately small MusicBrainz client: the two lookups the [identity bridge](identity.md) needs
to get from a streaming URL to a MusicBrainz artist id (MBID) and from there to a Wikidata item.
There is no generic request and no search, and no way to ask for tags, ratings, annotations or
genres, because those sub-resources are not public-domain data.

## Usage

```ts
import { createMusicBrainzClient, wikidataIdFromRelations } from 'music-api-toolkit/musicbrainz';

const musicbrainz = createMusicBrainzClient({
  userAgent: { name: 'my-app', version: '1.0.0', contact: 'https://example.org/contact' },
  maxCooldownWaitMs: 5_000, // optional: how long a call waits for a pause the service asked for
});

// Which MusicBrainz artist has this Apple Music URL among its relations?
const [mbid] = await musicbrainz.findArtistIdsByUrls([
  'https://music.apple.com/us/artist/1000000001',
  'https://music.apple.com/gb/artist/1000000001',
]);

if (mbid !== undefined) {
  const relations = await musicbrainz.getArtistUrlRelations(mbid);
  console.log(mbid, relations === null ? null : wikidataIdFromRelations(relations));
}
```

MusicBrainz stores an artist's Apple Music URL in the form of the artist's home storefront, so a
lookup has to ask for every form it may have been entered under. The identity bridge does this for
you (`appleStorefronts`).

## Configuration

`createMusicBrainzClient(config)` takes a `MusicBrainzClientConfig`:

| Option              | Default          | Meaning                                                                                                                                       |
| ------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `userAgent`         | required         | `name/version (contact)` as a string, or `{ name, version, contact }`. `ConfigError` without a compliant one.                                 |
| `fetch`             | platform `fetch` | Any `FetchLike`.                                                                                                                              |
| `logger`            | silent           | `{ debug, warn }`.                                                                                                                            |
| `minIntervalMs`     | `1100`           | Start-to-start spacing of all requests of this client. A value under `1000` is refused with `ConfigError`.                                    |
| `timeoutMs`         | `6000`           | Per request. The service answers fast or, in a bad hour, not at all.                                                                          |
| `maxCooldownWaitMs` | `10000`          | How long a call waits for a pause the service asked for with `Retry-After`. A longer pause rejects calls unsent (see below). `0` never waits. |

The client has no cache of its own. The identity bridge caches what it reads through it.

## Methods

| Method                        | Returns                                  | Notes                                                                                                                                                                                                    |
| ----------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `findArtistIdsByUrls(urls)`   | `string[]`                               | Artist ids related to any of the URLs, in one batched lookup, de-duplicated, in the order of `urls`. `[]` = none stored (HTTP 404 included), or an empty `urls` (no request). At most 100 URLs per call. |
| `getArtistUrlRelations(mbid)` | `MusicBrainzArtistUrlRelation[] \| null` | `{ type, url, ended }` per relation. `null` = no such artist.                                                                                                                                            |

Helpers:

| Helper                               | Does                                                                                                                                     |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `isMbid(value)`                      | Whether the value is a UUID, in either letter case.                                                                                      |
| `wikidataIdFromRelations(relations)` | The Wikidata item id of the first `wikidata` relation that has not ended, or `null`. The relation type decides, not the look of the URL. |

## Behaviour and the provider rule behind it

- **One request a second.** MusicBrainz requires that a client application never makes more than
  one call per second; above that rate every request from the address is declined with HTTP 503.
  The client sends strictly one request at a time, 1 100 ms apart, through one queue, and refuses
  to be configured faster.
- **No retry.** A failed turn is not repeated: every caller behind it would wait on a host that
  just failed to answer.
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
  a page set: there the service sees the browser's own string and may throttle the client as
  anonymous. Prefer calling MusicBrainz from a server or a native app.
- **Only checked ids leave the client.** Returned ids are well-formed UUIDs, lower-cased. `mbid`
  arguments are validated before they become a path segment.

Because of the pacing, do not call this client once per row of a list. The identity bridge
exposes it only through opt-in modes for that reason.

## Errors

| Error                                        | When                                                                                                                                         |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                | No compliant User-Agent, no `fetch` in the runtime, `minIntervalMs` under 1 000, a non-positive `timeoutMs`, a negative `maxCooldownWaitMs`. |
| `TypeError`                                  | `urls` is not an array of non-empty strings; `mbid` is not a UUID.                                                                           |
| `RangeError`                                 | More than 100 URLs in one lookup.                                                                                                            |
| `RateLimitError`                             | HTTP 503 or 429; and, without a request, any call while a pause longer than `maxCooldownWaitMs` is in force.                                 |
| `HttpError`                                  | Any other non-ok status except 404.                                                                                                          |
| `TimeoutError`, `NetworkError`, `ParseError` | No answer in time, a failed connection, an ok answer that is not JSON.                                                                       |

## Unverified against the live API

- The cap of 100 `resource` parameters on one URL lookup is taken from the MusicBrainz
  documentation and was not checked against the live service. The identity bridge sends 18.

## Terms

- [MusicBrainz API](https://musicbrainz.org/doc/MusicBrainz_API) and
  [rate limiting](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting): "All users of the API
  must ensure that each of their client applications never make more than ONE call per second."
- "Non-commercial use of this web service is free; please see our commercial plans or contact us
  if you would like to use this service commercially." See the
  [MetaBrainz supporter plans](https://metabrainz.org/supporters/account-type).
- Core data (artist ids, URL relations) is CC0. Supplementary data (tags, ratings, annotations) is
  CC BY-NC-SA 3.0 and is not exposed by this library.
- This library is not affiliated with or endorsed by the MetaBrainz Foundation.
