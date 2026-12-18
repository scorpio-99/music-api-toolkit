# ticketmaster

```ts
import { createTicketmasterClient } from 'music-api-toolkit/ticketmaster';
```

A typed client for the Ticketmaster Discovery API v2: concerts, attractions (Ticketmaster's word
for an artist or act) and venues. Its centrepiece is finding the right attraction for an artist:
by MusicBrainz id when the attraction carries one, and by a guarded name match otherwise.

What it is not: there is no purchase flow, no inventory or availability, and no Partner API. An
event links to its Ticketmaster page (`event.url`) for the purchase.

The names this page uses from core (errors and their guards, `Cache`, `Logger`, `FetchLike`,
`RequestPriority`, `QueueTicket`, `StaleAnswerEvent`, `StaleOnError`, `StallBreakerOptions`, …)
are documented in [core.md](core.md); the root entry exports them too.

Contents:

- [Usage](#usage)
- [Getting an API key](#getting-an-api-key)
- [Configuration](#configuration)
- [Methods](#methods)
- [Artist matching](#artist-matching)
- [The event model](#the-event-model)
- [Upsell collapse](#upsell-collapse)
- [Rate limits: quota vs throttle](#rate-limits-quota-vs-throttle)
- [Paging](#paging)
- [Behaviour and the provider rule behind it](#behaviour-and-the-provider-rule-behind-it)
- [Caching](#caching)
- [Errors](#errors)
- [Known limitations](#known-limitations)
- [Unverified against the live API](#unverified-against-the-live-api)
- [Terms](#terms)
- [Exports](#exports)

## Usage

From a MusicBrainz id to the attraction, and from the attraction to its events:

```ts
import { createTicketmasterClient } from 'music-api-toolkit/ticketmaster';

const ticketmaster = createTicketmasterClient({ apiKey: 'YOUR_TICKETMASTER_API_KEY' });

// The artist as you know them. The MBID comes from the identity bridge (`links.mbid`).
const artist = { name: 'Nova Lark', mbid: '11111111-2222-4333-8444-555555555555' };

// Step 1: which attraction is this artist?
const match = await ticketmaster.resolveAttraction(artist);
console.log(match?.attraction.id, match?.matchedBy); // 'musicbrainz' when the ids agree

// Step 2: that attraction's upcoming events.
if (match !== null) {
  const { events, truncated } = await ticketmaster.getEventsByAttraction(match.attraction.id);
  for (const event of events) {
    console.log(event.start.localDate, event.venue?.name, event.venue?.city, event.url);
  }
  if (truncated) console.log('The read stopped at the paging cap; there are more events.');
}
```

Or both steps in one call, with the guarded keyword fallback for artists without an attraction:

```ts
import type { TicketmasterArtistRef, TicketmasterClient } from 'music-api-toolkit/ticketmaster';

declare const ticketmaster: TicketmasterClient;
declare const artist: TicketmasterArtistRef;

const result = await ticketmaster.getEventsForArtist(artist, { countryCode: 'GB' });
console.log(result.source, result.match?.matchedBy, result.events.length);
```

`result.source` says how the events were found:

| `source`     | Meaning                                                                         |
| ------------ | ------------------------------------------------------------------------------- |
| `known-id`   | You passed `artist.attractionId`; no resolve ran.                               |
| `attraction` | `resolveAttraction` found a match (`result.match`), and its events were read.   |
| `keyword`    | No attraction resolved; the events come from the guarded keyword search.        |
| `none`       | No attraction resolved and `keywordFallback` is `false` (or the name is empty). |

`result.truncated` is `true` when the read behind the answer stopped early: the deep-paging cap or
`maxItems` on the attraction paths; on the keyword path, a search that reported more hits than the
one page that was read (a full page without a reported total counts as more), or a list cut to
`maxItems`.

Once you have a match, keep `match.attraction.id` and pass it as `artist.attractionId` next time:
that skips the resolve (`result.match` is then `null`; the id is yours already). Keep matches; ask
again later for misses. `null` means "no trustworthy match now", and an artist gains an attraction
when a tour is announced.

## Getting an API key

The library ships no key. Each user registers their own application on the Ticketmaster Developer
Portal (developer.ticketmaster.com, the site that publishes the
[API Terms of Use](https://developer.ticketmaster.com/support/terms-of-use/)) and passes the key
the portal issues as `apiKey`. The licence is not transferable, so a key is not shared between
projects or handed to other people. Per Ticketmaster's developer documentation a key's default
quota is 5,000 calls a day.

The key travels in the URL of every request, as the `apikey` query parameter, to the host
`baseUrl` names. A key built into an app or a web page is readable by anyone who has the app or
the page: treat it as public there, or keep it on a server and call the API through a proxy of
your own.

## Configuration

`createTicketmasterClient(config)` takes a `TicketmasterClientConfig`.

| Option                    | Default                                           | Meaning                                                                                                                                                      |
| ------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apiKey`                  | required                                          | Your own Discovery API key. Sent as the `apikey` query parameter to `baseUrl`; it reaches no cache key, log line or error field.                             |
| `fetch`                   | platform `fetch`                                  | Any `FetchLike`. It receives every request URL, the key included.                                                                                            |
| `cache`                   | an in-memory cache of the client's own            | A `Cache`, or `false`: nothing is stored, neither in a cache nor in the client's own memory. See [Caching](#caching).                                        |
| `logger`                  | silent                                            | A `Logger` (`{ debug, warn }`). A logger that throws never fails a read.                                                                                     |
| `now`                     | `Date.now`                                        | The clock of the client's own memory, of the "upcoming" filter and of the age stamped on what it stores, epoch ms. Request pacing runs on runtime clocks.    |
| `baseUrl`                 | `'https://app.ticketmaster.com/discovery/v2'`     | The API root. The key goes to this host. `https://host[:port][/path]` only, no user name, password, query or fragment. A non-default root is in every key.   |
| `allowLoopbackHttp`       | `false`                                           | Accept an `http:` `baseUrl` on a loopback host (`localhost`, `127.x.x.x`, `[::1]`): a local test server or proxy.                                            |
| `locale`                  | `'*'`                                             | Discovery `locale`, a non-empty string.                                                                                                                      |
| `segmentId`               | `TICKETMASTER_MUSIC_SEGMENT_ID`                   | The segment every events and attractions query is pinned to. `null` removes the pin (sports, theatre and film come back too).                                |
| `timeoutMs`               | `15000`                                           | Per request, from the moment it is sent, body read included; queue time is not part of it. A positive number.                                                |
| `maxQueueMs`              | `false`                                           | The longest one request may wait for its turn before it is sent; then it rejects with `TimeoutError` (`queued: true`), unsent. A positive number or `false`. |
| `stallBreaker`            | `{ failures: 2, cooldownMs: 10000 }`              | After that many requests in a row timed out or lost their connection, every request is refused with `StalledError` for `cooldownMs`. `false`: off.           |
| `rateLimit`               | see [Rate limits](#rate-limits-quota-vs-throttle) | `TicketmasterRateLimitConfig`: pacing and the least pause after a 429.                                                                                       |
| `retry`                   | see [Rate limits](#rate-limits-quota-vs-throttle) | `TicketmasterRetryConfig`: when one request is sent again, and the shared pause after a throttle answer. Every re-send is one more call to the API.          |
| `ttl`                     | see [Caching](#caching)                           | `TicketmasterTtlConfig`, `maxStaleMs` included. The fields that hold Event Content are refused above 24 hours.                                               |
| `coordinateDecimals`      | `2`                                               | Decimal places a coordinate is rounded to, in the request and in the cache key (about 1.1 km). A whole number from 0 to 6.                                   |
| `collapseUpsells`         | `true`                                            | Fold upsell / VIP sibling listings into their standard event. `false`, or `TicketmasterCollapseUpsellOptions`. See [Upsell collapse](#upsell-collapse).      |
| `images`                  | `'all'`                                           | Which images a resource keeps (`TicketmasterImageSelection`): `'all'`, `'none'`, or a list of picks, one kept image per pick. Part of the cache key.         |
| `genreRules`              | `TICKETMASTER_DEFAULT_GENRE_RULES`                | `TicketmasterGenreRules`: the word lists of the same-name guard. English genre names by default; see [Genre rules](#genre-rules).                            |
| `tributePattern`          | `TICKETMASTER_TRIBUTE_PATTERN`                    | Names of tribute and cover acts, which the resolve never picks by name. `null`: no candidate is treated as one.                                              |
| `getArtistGenres`         | none                                              | `TicketmasterArtistGenreSource`: genres of the asking artist, for the same-name guard.                                                                       |
| `onQuota`                 | none                                              | Called with a `TicketmasterQuotaSnapshot` for every response that carries a usable rate-limit reading.                                                       |
| `onRateLimit`             | none                                              | Called with a `TicketmasterRateLimitEvent` for every 429, after classification, before any re-send or throw.                                                 |
| `onStale`                 | none                                              | Called with a `StaleAnswerEvent` every time a read is answered from a stored copy because its request failed. See [Caching](#caching).                       |
| `staleOnError`            | `'reads'`                                         | `StaleOnError`: which failed reads a stored copy may answer. See [Caching](#caching).                                                                        |
| `keywordFallbackPageSize` | `50`                                              | Events the keyword fallback of `getEventsForArtist` asks for in its one request. A whole number from 1 to 200; part of the cache key.                        |

An invalid configuration throws `ConfigError` when the factory runs:

- no `apiKey`, or a blank one;
- an option the client does not read, at the top level or inside `rateLimit`, `retry`, `ttl`,
  `genreRules`, `collapseUpsells` or an image pick (a misspelt name would otherwise leave its
  default in force);
- `null` for an option or a field of an option group where `undefined` means "the default"
  (`logger`, `now` and `baseUrl` included); only `segmentId` and `tributePattern` give `null` a
  meaning of their own;
- a `logger` that is not an object;
- a `fetch` that is not a function, or no `fetch` option on a runtime without a global `fetch`; a
  `cache` that is not a `Cache` or `false`;
- a `baseUrl` that is not `https:` (or `http:` on a loopback host with `allowLoopbackHttp`), or
  that carries a user name, password, query or fragment;
- a `now`, `getArtistGenres`, `onQuota`, `onRateLimit` or `onStale` that is not a function;
- a `timeoutMs` that is not a positive number; a `maxQueueMs` that is not a positive number or
  `false`; a `stallBreaker` that is neither options nor `false`;
- a `rateLimit.requestsPerSecond`, `retry.attempts` or `retry.throttleAttempts` that is not a
  whole number of at least 1; a negative or non-finite duration in `rateLimit`, `retry` or `ttl`;
- `ttl.eventsMs`, `ttl.eventMs`, `ttl.searchMs`, `ttl.emptyArtistEventsMs`, `ttl.venuesMs` or
  `ttl.maxStaleMs` above 24 hours (see [Caching](#caching));
- a `staleOnError` that is not one of its three values; a `keywordFallbackPageSize` that is not a
  whole number from 1 to 200; a `coordinateDecimals` that is not a whole number from 0 to 6;
- a `genreRules` list that is not an array of strings; a `tributePattern` that is not a `RegExp`
  or `null`; a `collapseUpsells` or image pick with a field of the wrong type.

The callbacks (`onQuota`, `onRateLimit`, `onStale`) may be `async`. What one throws, or what a
promise it returns rejects with, is logged (`warn`) and never fails a read.

Create one client per key and process: every instance has its own limiter, quota state and
memory, and several instances together overrun the key's per-second budget.

Options every read accepts (`TicketmasterReadOptions`):

| Option       | Default      | Meaning                                                                                                                              |
| ------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `refresh`    | `false`      | Go to the network. The stored copy is replaced only on success; a failure is thrown, unless `staleOnError` is `'reads-and-refresh'`. |
| `priority`   | `'normal'`   | `RequestPriority`: `'high'`, `'normal'` or `'low'`; any other value rejects with `TypeError` before anything happens.                |
| `retry`      | the client's | `TicketmasterRetryOverride`: this read's own bounds `{ attempts?, throttleAttempts?, maxDelayMs? }`, each capped by the client's.    |
| `ticket`     | one per read | A `QueueTicket` from `createQueueTicket`: requests of one ticket keep their place in the queue. Pass one to make several reads one.  |
| `maxQueueMs` | the client's | This read's bound on the time each of its requests waits for its turn: a positive number or `false`.                                 |

A waiting request is served before every waiting request of a lower priority; a priority passed
over for a while (core's ageing bound) gets the next turn. Within a priority, requests are served
call by call: every read takes a queue ticket of its own, so a call that sends several requests (a
page walk, the chunks of an id list, the resolve and then the events of an artist) keeps its
place instead of going to the back behind every call made after it.

`retry` on a read is for a read a person is waiting on, which should fail fast where background
work may wait out a throttle: `{ attempts: 1, throttleAttempts: 1 }` sends each request once and
rejects with its first 429 or 5xx. A lower `maxDelayMs` refuses the read at once while the
client's shared pause has more than that left; it never shortens the pause itself (see
[Rate limits](#rate-limits-quota-vs-throttle)). A field that is not a whole number of at least 1
(`maxDelayMs`: a number of at least 0) rejects with `RangeError`, an unknown field or a `retry`
that is not an object with `TypeError`, before any request. `retry` is not part of the cache key:
a read answered from the cache, or one that joins a request already in flight, is not affected.

`refresh` goes to the network in every mode. With the default `staleOnError: 'reads'` a failed
refresh rejects with the failure and is never answered from a stored copy, the event index
included. A refresh that arrives while a plain read of the same key is in flight shares that
request, and under `'reads'` not a stored answer that stood in for its failure. A plain read that
arrives while a refresh of the same key is in flight keeps its own rule: a copy inside its TTL
may answer it at once (the default cache does; one that joins requests first, like the persistent
adapter in [core.md](core.md#the-cache-contract), answers with the refresh's result), without one it
shares the refresh's request, and when that fails a copy up to `ttl.maxStaleMs` old may answer it.
`getEventsForArtist` narrows what `refresh` covers: it re-reads the events, not the attraction
candidates (see [Methods](#methods)).

## Methods

`TicketmasterClient` (each method group is listed below the table):

| Method                                   | Returns                                    | Notes                                                                                                                   |
| ---------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `searchEvents(query, options?)`          | `TicketmasterPage<TicketmasterEvent>`      | ONE page of `/events` (`query.page`, `query.size`, default 100), in the API's order, with the client's upsell collapse. |
| `listEvents(query, options?)`            | `TicketmasterEventList`                    | Reads pages until a short one, the reported total, `maxItems`, or the deep-paging cap.                                  |
| `getEventsByAttraction(ids, options?)`   | `TicketmasterEventList`                    | Events of one or many attractions (upcoming by default); the ids go out in requests of 50. Sorted by start.             |
| `getEventsNear(center, options?)`        | `TicketmasterEventList`                    | Default: one request of 100 (`maxItems: 100`), `sort: 'relevance,desc'`, `upcomingOnly: false`.                         |
| `getEventsByVenue(venueId, options?)`    | `TicketmasterEventList`                    | Every event of one venue: default `sort: 'date,asc'`, `upcomingOnly: false`.                                            |
| `getEvent(id, options?)`                 | `TicketmasterEvent \| null`                | `null` means gone (404 or 410) and nothing else. See [The event index](#the-event-index).                               |
| `countEventsByVenue(venueIds, options?)` | `TicketmasterVenueEventCounts`             | `{ counts, truncated }`: upcoming events per venue. See below.                                                          |
| `searchAttractions(keyword, options?)`   | `TicketmasterPage<TicketmasterAttraction>` | ONE page: `size` (default 20), `page`, `segmentId`.                                                                     |
| `getAttraction(id, options?)`            | `TicketmasterAttraction \| null`           | `null` for 404 or 410 only.                                                                                             |
| `searchVenues(keyword, options?)`        | `TicketmasterPage<TicketmasterVenue>`      | ONE page: `size` (default 20), `page`, `sort`, `countryCode` (biases the ranking toward one market).                    |
| `searchVenuesNear(center, options?)`     | `TicketmasterPage<TicketmasterVenue>`      | ONE page of venues around a point; the same options, default `sort: 'relevance,desc'`.                                  |
| `getVenue(id, options?)`                 | `TicketmasterVenue \| null`                | `null` for 404 or 410 only.                                                                                             |
| `resolveAttraction(artist, options?)`    | `TicketmasterAttractionMatch \| null`      | See [Artist matching](#artist-matching).                                                                                |
| `getEventsForArtist(artist, options?)`   | `TicketmasterArtistEvents`                 | Resolve, then events; else the keyword fallback. `refresh` re-reads the events, not the attraction candidates.          |
| `getQuota()`                             | `TicketmasterQuotaSnapshot \| null`        | The last reading of the rate-limit headers in this instance.                                                            |
| `quotaBlockedUntil()`                    | `number`                                   | Epoch ms until which the instance refuses calls after a spent day quota, else 0.                                        |
| `reset()`                                | `void`                                     | Removes all stored Ticketmaster content this client can reach. See [`reset()`](#cache-false-and-reset).                 |

A method named `search…` answers ONE page and never reads the next; every other read answers
everything it finds up to its cap. A single-resource read (`getEvent`, `getAttraction`, `getVenue`)
resolves `null` for 404 and 410 only; an ok answer whose body is not a JSON object is a
`ParseError`, and every other failure is thrown. A wrong path in a custom `baseUrl` is answered with
404 as well, so it too reads as "gone": check a custom root with a list read first. Every answer is
deep-frozen: it is shared with the cache, the client's memory and every other caller.

A `TicketmasterPage<T>` is `{ items, page }` with `page` a `TicketmasterPageInfo` (`size`,
`number`, `totalElements`, `totalPages`; the API's `page` object, or one built from what was
read). A `TicketmasterEventList` is `{ events, total?, truncated }`: `total` is
`page.totalElements` of the first response (before the collapse and the de-duplication) when the
API reported it; `truncated` says that the deep-paging cap or `maxItems` stopped the read before
the last page.

List options (`TicketmasterListOptions`, on every method that returns a `TicketmasterEventList`,
and on `getEventsForArtist`):

| Option            | Default                      | Meaning                                                                                                                                |
| ----------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `maxItems`        | drain to the deep-paging cap | Stop after this many items: a whole number of at least 1. Whole pages of `min(maxItems, 200)` are read when the query names no `size`. |
| `collapseUpsells` | the client's                 | This read's own setting: `true`, `false` or `TicketmasterCollapseUpsellOptions` (an unknown field is a `TypeError`).                   |
| `includeUndated`  | `true`                       | Keep events that have no date yet (they come last).                                                                                    |

- `getEventsByAttraction` takes `TicketmasterAttractionEventsOptions`: the list options plus
  `near`, `countryCode` and `upcomingOnly` (default `true`). `maxItems` applies per request of 50
  ids.
- `getEventsForArtist` takes `TicketmasterArtistEventsOptions`: those, plus `keywordFallback`
  (default `true`). `upcomingOnly`, `near`, `countryCode` and `maxItems` hold on the keyword
  fallback as well; there `maxItems` is an exact cut.
- `getEventsNear` takes `TicketmasterNearEventsOptions`: the list options plus `sort` and
  `upcomingOnly` (default `false`); `maxItems` defaults to 100.
- `getEventsByVenue` takes `TicketmasterVenueEventsOptions`: the list options plus `sort` and
  `upcomingOnly` (default `false`).
- `searchAttractions` takes `TicketmasterAttractionSearchOptions` and `searchVenues` /
  `searchVenuesNear` take `TicketmasterVenueSearchOptions`: the read options plus `size` (a whole
  number from 1 to 200, default 20) and `page` (zero-based, default 0).

`TicketmasterEventQuery` (for `searchEvents` and `listEvents`):

| Field                          | Meaning                                                                                                                      |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `keyword`                      | Free text, matched by the API against event names, venues and descriptions; trimmed, a blank one is no filter.               |
| `attractionId`, `venueId`      | One id or a list, sent comma-separated, de-duplicated and sorted; an empty list is a `TypeError`.                            |
| `near`                         | A `TicketmasterGeoCircle`; see below.                                                                                        |
| `countryCode`                  | ISO 3166-1 alpha-2; trimmed and upper-cased.                                                                                 |
| `startDateTime`, `endDateTime` | A `Date` or epoch ms, sent as `YYYY-MM-DDTHH:mm:ssZ` (UTC, whole seconds). Anything that is no valid date is a `RangeError`. |
| `upcomingOnly`                 | Shorthand for `startDateTime` = now; ignored when `startDateTime` is given.                                                  |
| `sort`                         | A `TicketmasterEventSort`. Default: the API's own order.                                                                     |
| `size`                         | Events per page, a whole number from 1 to 200 (`RangeError` otherwise). Default 100 for `searchEvents`, 200 for a list read. |
| `page`                         | Zero-based; read by `searchEvents` only (the list methods start at page 0). `(page + 1) * size` must be at most 1,000.       |
| `segmentId`                    | Overrides the client's segment pin for this call; `null` removes it.                                                         |
| `extra`                        | Documented parameters the type does not model (`classificationName`, `dmaId`, …); part of the cache key.                     |

`extra` may not name a parameter the client writes itself, in any casing: `apikey`, `size`,
`page`, `locale`, `segmentId`, `sort`, `keyword`, `attractionId`, `venueId`, `geoPoint`,
`latlong`, `radius`, `unit`, `countryCode`, `startDateTime` and `endDateTime`; nor a name that
starts with `~`. Such a name, an empty name or a value that is not a string throws `TypeError`:
through `extra`, `size` and `page` would pass the deep-paging check unseen and `apikey` would
replace the key. Use the typed field instead.

A geo circle (`TicketmasterGeoCircle`, for `near` and `center`) is
`{ latitude, longitude, radius, unit? }` with `unit` a `TicketmasterDistanceUnit` (`'km'`, the
default, or `'miles'`). A latitude outside -90 to 90, a longitude outside -180 to 180 or a radius
that is not above 0 is a `RangeError`, another unit a `TypeError`. The point is rounded to
`coordinateDecimals`, the radius to a whole number of at least 1, before the request is sent.

`getEventsForArtist` with `refresh` re-reads the events only: which attraction an artist is does
not change with a pull, and re-reading the candidates would cost one more request per artist. Its
resolve step is a plain read, so a failed candidates request may be answered from a stored copy
(and reported through `onStale`) inside such a call. Call
`resolveAttraction(artist, { refresh: true })` to re-read the candidates.

`countEventsByVenue` counts **upcoming** events (start at or after the moment of the request),
after the client's upsell collapse: the number `getEventsByVenue(id, { upcomingOnly: true })`
would return, not the venue's `upcomingEventsTotal`. Every asked id has an entry in `counts`, 0
for a venue without events; an event that names several asked venues counts for each. The ids
are read in groups of 15, each drained in pages of 200 full event records, so the call downloads
every upcoming event of those venues (up to 1,000 per group) to return a few numbers: a page of
200 events is large (assumed: about a megabyte or more of JSON). `truncated` is `true` when the deep-paging cap ended
the read of at least one group; the tallies are then lower bounds. A failed group rejects the
whole call with the failure itself.

**Order.** Every list answer puts undated events last. A list read with `sort: 'date,asc'`
(`getEventsByVenue` by default, `listEvents` when you ask for it), every `getEventsByAttraction`
answer and the keyword fallback are sorted with `compareTicketmasterEventsByStart`; any other sort
keeps the server's order among the dated events. `searchEvents` returns the page as the API
ordered it.

```ts
import { createTicketmasterClient, pickTicketmasterImage } from 'music-api-toolkit/ticketmaster';

const ticketmaster = createTicketmasterClient({ apiKey: 'YOUR_TICKETMASTER_API_KEY' });

const nearby = await ticketmaster.getEventsNear(
  { latitude: 51.5072, longitude: -0.1276, radius: 40, unit: 'km' },
  { upcomingOnly: true, priority: 'high' },
);
for (const event of nearby.events) {
  const image = pickTicketmasterImage(event.images, { minWidth: 600, ratio: '16_9', excludeFallback: true });
  console.log(event.name, event.start.localDate, image?.url, image?.attribution);
}

// A query the typed fields do not cover; `extra` may not name a reserved parameter.
const jazz = await ticketmaster.listEvents(
  { countryCode: 'GB', upcomingOnly: true, sort: 'date,asc', extra: { classificationName: 'Jazz' } },
  { maxItems: 200, priority: 'low' },
);
console.log(jazz.events.length, jazz.total, jazz.truncated);

// Upcoming events per venue, for a list of venues.
const { counts, truncated } = await ticketmaster.countEventsByVenue(['YOUR_VENUE_ID', 'ANOTHER_VENUE_ID']);
console.log(counts['YOUR_VENUE_ID'], truncated ? '(a lower bound)' : '');
```

## Artist matching

`resolveAttraction(artist)` searches attractions by the artist's name (one request of 50
candidates) and then decides. An empty name resolves to `null` without a request; a missing or
malformed `artist.mbid` is ignored, not an error.

1. **Identity.** The first candidate whose MusicBrainz ids (`externalLinks.musicbrainz`) contain
   `artist.mbid` wins outright, before any name or genre rule. A namesake's attraction never
   carries the right id.
2. **Name tiers.** Otherwise, among the remaining candidates: exact name (case, diacritics, outer
   white space and a leading "the" ignored), then the artist's name as whole words at the start of
   the candidate's name, then as whole words anywhere in it ("Tide" is not found in "Tidewell", nor
   "Oar" in "Boardwalk Revue"; in scripts written without spaces any position is a word
   edge). The first non-empty tier decides. Inside it, the candidates whose genres conflict with
   the artist's are dropped, and of the rest the one with the most upcoming events wins (the
   touring act, not an inactive namesake).
3. **No match.** No tier, or the deciding tier emptied by the genre rule: `null`. Never a looser
   tier and never the first candidate: the record that names the artist more closely is the
   evidence that the looser hits are other acts, and a wrong pick, once kept, delivers another
   artist's tour.

A candidate is excluded from the name tiers when

- it is a **tribute or cover act** of the artist: its name matches `tributePattern` and the
  artist's own name does not (`isTicketmasterTributeAct`; an act really named "… Experience"
  still resolves to itself);
- it **provably is another artist**: you passed an `mbid`, the candidate carries MusicBrainz ids
  and none is yours.

A candidate the API sent without an id cannot be a match, but it still takes part: when it is the
pick of the deciding tier the answer is `null`, not the best of a looser tier.

### The same-name guard and the injected genre resolver

Many attractions carry no MusicBrainz id. For those, the only signal that separates two acts with
one name is genre: a jazz pianist is not the metal band of the same name. The library does not
know your artist's genres, so you inject them:

- `artist.genres`, when you already hold them, or
- `getArtistGenres(artist)` in the client configuration, called only when the name tiers are
  needed (never for an identity match, and never when no candidate reaches a name tier).

`TicketmasterArtistRef`:

| Field          | Meaning                                                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------------------- |
| `name`         | Required, a string.                                                                                        |
| `mbid`         | MusicBrainz artist id. Enables the identity match. `null` (as the identity bridge answers it): none known. |
| `genres`       | Genres of this artist when you already have them; a non-empty list skips `getArtistGenres`.                |
| `attractionId` | A known attraction id: skips the resolve entirely.                                                         |
| `ids`          | Opaque ids handed through to `getArtistGenres` (a catalog id, a Wikidata id); never read here.             |

A `name` that is not a string, an `mbid` that is neither a string nor `null`, or a `genres` that
is not an array of strings rejects with `TypeError` before any request.

Any genre source works: the `genreNames` of an Apple Music artist, or Wikidata genres:

```ts
import { createTicketmasterClient } from 'music-api-toolkit/ticketmaster';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const wikimedia = createWikimediaClient({ userAgent: 'my-app/1.0.0 (https://example.org/contact)' });
const wikidata = createWikidataClient({ wikimedia });

const ticketmaster = createTicketmasterClient({
  apiKey: 'YOUR_TICKETMASTER_API_KEY',
  getArtistGenres: async (artist) => {
    const qid = artist.ids?.['wikidata'];
    if (qid === undefined) return [];
    const genres = await wikidata.getGenres(qid, { languages: ['en'] });
    return genres.map((genre) => genre.label);
  },
});

const result = await ticketmaster.getEventsForArtist({
  name: 'Nova Lark',
  ids: { wikidata: 'Q1000001' }, // the artist's Wikidata item, from the identity bridge
});
console.log(result.source);
```

The conflict rule (`ticketmasterGenresConflict`) is narrow on purpose. It rejects only when

- both sides carry genre labels (missing data is unknown, not a mismatch; a catch-all genre such as
  "Other" is a label like any other, so it conflicts with a discriminative genre),
- the **artist** side holds at least one discriminative genre as whole words (by default:
  hip-hop, rap, jazz, classical, opera, K-pop, J-pop, Latin, reggaeton, reggae, country, metal,
  electronic, dance, EDM, house or techno; `rap` is found in "Hip-Hop/Rap", not in "Music
  Therapy"),
- and the two sides share no word after normalisation. Related families are grouped; by default:
  rap / hip-hop / grime / drill; R&B / soul / funk; dance / electronic / EDM / house / techno /
  dubstep; Latin / reggaeton; folk / songwriter / singer; metal / hardcore.

An artist filed only under umbrella genres (pop, rock, alternative, indie, folk,
singer/songwriter) is never rejected: Ticketmaster files acts under them freely, and a rule that
let any non-overlap reject would remove a real artist's only attraction. The attraction side is
its classification's genre and sub-genre.

Without `getArtistGenres` and without `artist.genres` the guard has no signal and never rejects.
When `getArtistGenres` rejects or throws, `resolveAttraction` rejects too: a name-only pick made
without the guard is exactly the wrong answer a caller would keep. An empty answer, or one that is
not an array, degrades to name-only.

### Genre rules

The word lists behind the guard are `TICKETMASTER_DEFAULT_GENRE_RULES` (`TicketmasterGenreRules`):

| Field                   | Meaning                                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------------------------- |
| `discriminativeMarkers` | The only genres allowed to reject: words looked for in an artist label.                               |
| `aliasGroups`           | Families providers split differently: any word of a group matches any other of the group.             |
| `stopWords`             | Words that say nothing about a genre and never count as shared (default: music, and, the, a, de, la). |

**The defaults are English genre names**, and a starting selection, not a complete taxonomy. The
Discovery API writes its classifications in English ("Hip-Hop/Rap", "Country"). With artist genres
in another language ("Klassik", "Música clásica") no default marker is found, so the guard never
rejects and a namesake's attraction passes. Either ask your catalog for English names, or pass
`genreRules` in the client configuration. A field you give **replaces** the default list of that
field; spread the default to extend it:

```ts
import { createTicketmasterClient, TICKETMASTER_DEFAULT_GENRE_RULES } from 'music-api-toolkit/ticketmaster';

const ticketmaster = createTicketmasterClient({
  apiKey: 'YOUR_TICKETMASTER_API_KEY',
  genreRules: {
    // "Klassik" may reject, and it shares a word with Ticketmaster's "Classical".
    discriminativeMarkers: [...TICKETMASTER_DEFAULT_GENRE_RULES.discriminativeMarkers, 'klassik'],
    aliasGroups: [...TICKETMASTER_DEFAULT_GENRE_RULES.aliasGroups, ['klassik', 'classical']],
  },
});

const match = await ticketmaster.resolveAttraction({ name: 'Nova Lark', genres: ['Klassik'] });
console.log(match?.attraction.name);
```

Labels are compared lower-cased with diacritics removed and split into words; single letters are
dropped. `ticketmasterGenresConflict` and `isTicketmasterNamesakeEvent` take the same rules as an
optional last argument; an unknown field there is a `TypeError`.

### The keyword fallback

When no attraction resolves, `getEventsForArtist` searches events by keyword: one request of
`keywordFallbackPageSize` events (50 by default), `sort: 'date,asc'`, upcoming events only unless
you pass `upcomingOnly: false`. It keeps only what is safe:

- events with the artist's name in their **lineup** (the keyword search also matches titles,
  venues and descriptions);
- not an event of an attraction that provably is another artist: when you pass an `mbid`, an event
  is dropped when every lineup entry of that name is an attraction the resolve excluded for
  carrying other MusicBrainz ids only;
- not a namesake's event: an event whose every lineup entry of that name conflicts with the
  artist's genres is dropped (`isTicketmasterNamesakeEvent`);
- inside your scope: the keyword search is worldwide, so `near` and `countryCode` are applied to
  the results (both, when both are given). An event without coordinates cannot prove it is in
  range and is dropped under `near`; one without a country code is dropped under `countryCode`.

Only that one page is read. The result is sorted with `compareTicketmasterEventsByStart`, then cut
to `maxItems` when you passed one, so what stays are the next shows. `result.truncated` is `true`
when the API reported more hits than the page held, or `maxItems` cut the list. The reported total
decides: a full page whose total says it was every hit is not truncated. Only when the answer names
no total does a full page count as more. `collapseUpsells` and `includeUndated` apply as on every
list. When `getArtistGenres` fails on this path only (the resolve did not need it), the namesake
rule runs without genres instead of failing the fallback.

Switch it off with `keywordFallback: false`.

## The event model

Results are a neutral, JSON-serialisable model (`TicketmasterEvent`), not the raw API shape, and
read-only: every object is deep-frozen.

### Dates, and undated events

`event.start` is a `TicketmasterEventStart`:

| Field                    | Meaning                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `start.dateTime`         | UTC instant (ISO 8601). Present only when the API has a start time.                                   |
| `start.localDate`        | The **venue's** calendar day, `YYYY-MM-DD`. Every calendar-day decision reads this first.             |
| `start.localTime`        | Venue-local wall time, `HH:mm:ss`.                                                                    |
| `start.dateUndetermined` | No day yet: the API flags `dateTBA` or `dateTBD`, or sends neither `dateTime` nor `localDate`.        |
| `start.dateOnly`         | A day but no time: the API flags `timeTBA` or `noSpecificTime`, or sends a day without an instant.    |
| `start.flags`            | The API's four flags, unmerged. An event flagged `dateTBD` can still carry a placeholder `localDate`. |
| `timezone`               | IANA zone of the event (on the event, not on `start`; the venue's when the event names none).         |

Announced shows without a date are real: a tour is often published before its dates are. They are
**included** by default, flagged `dateUndetermined`, and sorted **last**. Pass
`includeUndated: false` to leave them out.

`compareTicketmasterEventsByStart` sorts ascending the same way on every runtime: by the venue's
calendar day, then its wall time, then the instant for events at the same local minute. A
date-only event stands at the start of its own day, never ahead of the shows of the evening
before, whatever the time zone of the process; an event without a venue day sorts by the UTC day
and time of its instant; undated events come last. Two timed events in different zones on the
same local day order by their local times: the order of a calendar, not of a clock.

`ticketmasterEventStartMs(event)` is the start as epoch ms: the instant when the API has a time,
else the **runtime-local** midnight of the venue day, `NaN` for an undated event. For a date-only
event the number depends on the time zone of the process, so show it with the event's `timezone`
and do not sort by it.

### Other fields

- `url`: the Ticketmaster event page; link to it for the purchase.
- `attractions`: the lineup (`TicketmasterEventAttraction`) in billing order as published. The API
  has no headliner/support role.
- `venue`: the first embedded venue (`TicketmasterEventVenue`). `nameDerivedFromUrl` is `true`
  when the name was recovered from the venue URL slug (diacritics are lost there).
- `status`: a `TicketmasterEventStatus` (`onsale`, `offsale`, `canceled`, `postponed` or
  `rescheduled`); anything else arrives verbatim as `statusRaw`.
- `classification`: segment, genre and sub-genre (`TicketmasterClassification`).
- `priceRanges`: `TicketmasterPriceRange` entries (`type?`, `currency`, `min`, `max`, in units of
  the currency); only a band with a currency, a minimum and a maximum is kept.
- `sales` (`publicStart`, `publicEnd`, `presales`) and `doors.dateTime`: instants in ISO 8601 as
  the API writes them; `doors.localTime` is venue-local wall time.
- `images`: every image (`TicketmasterImage`) with `width`, `height`, `ratio`, `fallback` and,
  when the API supplies one, an `attribution` credit line. Use `pickTicketmasterImage`, not an
  array position (the first image is routinely a 2048 px asset).
- `packages` (`TicketmasterEventPackage`), `isPackageListing`: see
  [Upsell collapse](#upsell-collapse).

Every URL in a result (`url`, image URLs, venue and attraction URLs, `externalLinks`,
`seatmapUrl`) is provider text. The transform keeps only values that start with `http://` or
`https://` and drops every other scheme; check the host before you link where that matters.
Coordinates outside their range and MusicBrainz ids that are not well-formed UUIDs are dropped as
well; a venue or attraction record without an id comes out with `id: ''`.

`pickTicketmasterImage(images, options?)` takes `TicketmasterPickImageOptions`: `minWidth`
(default 0), `maxWidth` (default unbounded), `ratio` (one or several, best first, in the API's form
`'16_9'`), `prefer` (`'largest'`, the default, or `'smallest'` within the band),
`excludeFallback` (default `false`) and `outOfBand` (`'nearest'`, the default, or `'none'`). The
band is yours to set per slot: a list thumbnail might take `{ minWidth: 300, maxWidth: 800 }`, a
full-width header `{ minWidth: 1000 }`. An image without a usable `width` is never in a band.

When no image is inside the band, the rule is, in this order: the **smallest** image above it (too
large scales down cleanly); else the **widest** image below it; else the **first** image, when
none states a width. `ratio` and `prefer` do not apply there; `excludeFallback` does.
`outOfBand: 'none'` returns `undefined` instead, for a slot that would rather show its own
placeholder. Any other `outOfBand`, or an unknown option field, throws `TypeError`.

## Upsell collapse

Ticketmaster publishes VIP packages, box seats, premium upgrades and add-ons such as parking as
**separate events** next to the standard one. Unfiltered, one concert appears three or four times.
By default every list answer folds these onto the standard event of the same show as
`event.packages`:

```ts
import { createTicketmasterClient } from 'music-api-toolkit/ticketmaster';

const ticketmaster = createTicketmasterClient({ apiKey: 'YOUR_TICKETMASTER_API_KEY' });
const { events } = await ticketmaster.getEventsByAttraction('YOUR_ATTRACTION_ID');

for (const event of events) {
  const packages = (event.packages ?? []).map((entry) => entry.label).join(', ');
  console.log(event.name, packages === '' ? '' : `(also: ${packages})`);
}
```

The rules (`collapseUpsells` in the configuration; the pure function is
`collapseTicketmasterUpsells`, which returns a new array and leaves its input unchanged):

- **What is an upsell.** A listing whose name matches `TICKETMASTER_UPSELL_PATTERN` (VIP, box
  seats, premium, platinum, package, comfort seats, lounge, suite, upgrade, hospitality, meet &
  greet, fast track, shuttle, parking, …) **and** bills it: the marker stands in a billing segment
  of its own ("Nova Lark | VIP Packages", "Box Seats - Nova Lark"), or the name is nothing but
  marker words (`isTicketmasterUpsellName`). A marker in a title without such a break is not enough:
  "Velmar: Orchestral Suites" is a concert. A listing whose lineup holds a package next to an act,
  and a pure add-on, are upsells too.
- **What it gets wrong.** The rule reads names, so it cannot tell a package from a concert that is
  worded like one. A marker word anywhere behind a dash between spaces, a `|` or in brackets counts,
  also in a title: "Velmar - Orchestral Suites" and "Nova Lark - The Platinum Tour" are taken for
  upsells, and so is a show of an act whose own name holds a marker word ("Tidal Suite") when a
  support act is in its lineup or its title has such a break. Alone, such a concert is flagged
  `isPackageListing`; next to another show of the same act on that day in that city it is missing
  from the list and stands in that show's `packages`. So do not hide events by `isPackageListing`,
  and show `packages` where a missing concert would matter. `collapseUpsells: false` switches the
  collapse off, for the client or for one list read; an `upsellPattern` without the word in question
  keeps the rest of it.
- **Which standard.** Same show means the same venue day (`localDate`, else the UTC day of the
  instant) and city, and the same act: the two share a lineup entry, or, when the upsell's lineup
  names no act, its name names the standard's first act as whole words (a lineup entry counts as an
  act when it carries no marker word and the upsell's name names it too; listings without any lineup
  compare their titles). Of several standards that fit, the one at the same venue wins, then the one
  at the same start time, then the one whose title the upsell's name holds.
  An upsell is never folded onto a different artist playing the same city that day, except
  when its lineup names no act and its title holds that artist's name as whole words ("Nova Lark Live
  | VIP Packages" without a lineup, next to a show of an act called "Live"). An undated event is
  never grouped.
- **Orphans.** An upsell **without** a standard sibling survives, flagged `isPackageListing`:
  usually the standard sale sold out and was delisted, and this is the only listing left of a real
  show. Unless it is a pure add-on (`TICKETMASTER_ADDON_PATTERN`: vinyl room, shuttle, parking,
  "ticket not included"; tested on the event name and on the venue name, or the address line of a
  venue without a name): a sold-out show's parking listing would otherwise pose as a tour date. A
  real act whose name matches that pattern is dropped too when it stands alone;
  `dropOrphanAddOns: false` or a pattern of your own is the remedy.
- **Labels.** `ticketmasterPackageLabel(name)` is the short label of a package ("VIP Packages"):
  the last marked segment behind `|`, or a marked first segment before `-`, else the full name.
- **`getEvent`** cannot build `packages` on its own: the single-event endpoint knows nothing about
  sibling listings. The instance remembers the packages of every list answer it gave and attaches
  them to a later `getEvent` of the standard event, for at most 24 hours after their content was
  fetched (not with `cache: false`, where the instance remembers nothing).
- `searchEvents` collapses with the client's setting inside the one page it read; the list methods
  also take a per-read `collapseUpsells`.

`collapseUpsells: false` (client or read) returns the listings as the API publishes them.
`{ upsellPattern, addOnPattern, dropOrphanAddOns }` (`TicketmasterCollapseUpsellOptions`) replaces
the patterns. The setting is part of the cache key of what was computed with it. The patterns are
English naming habits observed in listings, a starting selection: with listings billed in another
language they find nothing and nothing is folded, and a provider can change its naming at any
time.

## Rate limits: quota vs throttle

A key has two budgets, and they fail differently:

|                       | Per-second throttle ("spike arrest")                                                     | Day quota                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Figure                | 5 a second (getting-started text) or 2 (FAQ), per the developer documentation            | 5,000 calls a day by default, per the developer documentation                                    |
| The library's default | 2 a second, at least 500 ms apart                                                        | Reads the `Rate-Limit*` headers of every response                                                |
| On a 429              | Every request of the client pauses (2 s, 4 s, 8 s, …); the request is sent up to 4 times | Nothing is re-sent: nothing succeeds before the reset, and each attempt would still be a call    |
| What you see          | Usually nothing; `RateLimitError` after the last send                                    | `TicketmasterQuotaError` with `resetAtMs`, on that call, on every queued one and every later one |
| `onRateLimit` `kind`  | `'spike'` (`'unknown'` for an unclassified 429)                                          | `'quota'`                                                                                        |

How a 429 is classified:

1. The gateway's fault code in the body decides: `…QuotaViolation` is the day quota,
   `…SpikeArrestViolation` the per-second throttle (matched by suffix).
2. A 429 **without** such a code is still the day quota when its headers say so:
   `Rate-Limit-Available` is 0 or less and `Rate-Limit-Reset` is a plausible reset (ahead of the
   clock and at most 25 hours out). Re-sending that request would only spend more of what is not
   there.
3. Anything else is `kind: 'unknown'` and treated like a per-second throttle.

**The shared pause.** A per-second or unclassified 429 pauses **every** request of the client,
queued and new, in every priority: one pause for the instance, not a back-off per request. It
lasts the `Retry-After` when the answer names one (at most 5 minutes), else
`retry.throttleBaseDelayMs` (2 s), doubling with each further throttle answer (answers to
requests sent before the pause began do not double it again) up to `retry.maxDelayMs` (10 s), and
at least `rateLimit.spikeCooldownMs` (1 s) or `rateLimit.unknownCooldownMs` (1.5 s). Any other
answer resets the doubling. A 503 that names its `Retry-After` pauses every request in the same
way. The throttled request queues again and waits the pause out in its turn; with the defaults a
request that keeps being throttled is given up after its fourth send, about 14 seconds in.

A request never waits for the pause longer than `retry.maxDelayMs` (or a read's lower
`retry.maxDelayMs`): when more is left it is refused at once, unsent, with `RateLimitError`
(`status` 429 or 503 of the answer that started the pause, `retryAfterMs` = what is left, message
`ticketmaster: paused after a throttle answer, request not sent`). An answer whose `Retry-After`
or cool-down is longer than that is not re-sent. After `retry.throttleAttempts` throttle answers in
a row the instance sends nothing until the pause in force ends: every request queued or made
meanwhile is refused the same way, and the first request after the pause probes the API.

**The day quota.** After a spent quota the instance refuses calls **without sending** until the
reset (`quotaBlockedUntil()`): until `Rate-Limit-Reset` when that is plausible by the same test,
else for `rateLimit.quotaBlockFallbackMs`. The block lives in that instance only, and `reset()`
does not lift it. A spent quota is a failure a stored copy may answer on a read without
`refresh`; that is the main purpose of the stale window.

`rateLimit` (`TicketmasterRateLimitConfig`):

| Option                 | Default                          | Meaning                                                                                    |
| ---------------------- | -------------------------------- | ------------------------------------------------------------------------------------------ |
| `requestsPerSecond`    | `2`                              | Requests per sliding second. A whole number of at least 1.                                 |
| `minIntervalMs`        | `ceil(1000 / requestsPerSecond)` | Least gap between the starts of two requests: a full window fired back to back is a burst. |
| `spikeCooldownMs`      | `1000`                           | The least shared pause after a per-second 429, at most 5 minutes.                          |
| `unknownCooldownMs`    | `1500`                           | The least shared pause after a 429 with no classifiable body, at most 5 minutes.           |
| `quotaBlockFallbackMs` | `1800000` (30 minutes)           | The quota block when a day-budget 429 carries no plausible reset.                          |

The core limiter adds its safety margin (`DEFAULT_RATE_MARGIN_MS`, 5 ms) to a positive gap and
to the one-second window: with the defaults two requests start 505 ms apart. The figures hold only
when one instance uses the key.

`retry` (`TicketmasterRetryConfig`; the two counts include the first send, and one loop counts
both, so a request is sent at most `max(attempts, throttleAttempts)` times in all):

| Option                | Default | Meaning                                                                                                                              |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `attempts`            | `2`     | Sends of a request that ends in a 5xx, a timeout or a lost connection. A whole number of at least 1. No other 4xx is ever re-sent.   |
| `baseDelayMs`         | `500`   | The wait before the first such re-send; it doubles per attempt, plus up to 500 ms of jitter. A `Retry-After` replaces it.            |
| `maxDelayMs`          | `10000` | The longest wait before any re-send, the ceiling of the shared pause's doubling, and the longest a request waits for that pause.     |
| `throttleAttempts`    | `4`     | Sends of a request answered with a per-second or unclassified 429. A whole number of at least 1. A spent day quota is never re-sent. |
| `throttleBaseDelayMs` | `2000`  | The first shared pause after a throttle answer that names no `Retry-After`; it doubles per further throttle answer.                  |

A request that timed out while still queued (`maxQueueMs`) was never sent and is not sent again;
neither is one the stall breaker refused.

Watch the quota with `onQuota` or `getQuota()`. A `TicketmasterQuotaSnapshot` is
`{ limit, available, over?, resetAtMs, observedAtMs }` (`resetAtMs` in epoch ms, 0 when the header
is absent); a `TicketmasterRateLimitEvent` is `{ kind, errorCode, resetAtMs?, path, willRetry }`,
with `errorCode` cut to 200 characters and `path` without the query (so without the key).

```ts
import { createTicketmasterClient, isTicketmasterQuotaError } from 'music-api-toolkit/ticketmaster';

const ticketmaster = createTicketmasterClient({
  apiKey: 'YOUR_TICKETMASTER_API_KEY',
  retry: { attempts: 1, throttleAttempts: 2 },
  onQuota: ({ available, limit }) => {
    if (available < limit * 0.1) console.warn(`Ticketmaster quota: ${available} of ${limit} left`);
  },
  onRateLimit: ({ kind, willRetry }) => console.warn(`Ticketmaster 429 (${kind}), retry: ${willRetry}`),
});

try {
  await ticketmaster.getEventsByVenue('YOUR_VENUE_ID');
} catch (error) {
  if (isTicketmasterQuotaError(error)) {
    console.warn('Day quota spent until', new Date(error.resetAtMs).toISOString());
  } else {
    throw error;
  }
}
```

## Paging

Per Ticketmaster's documentation the API refuses `size * page >= 1000`: nothing past item 1,000
can be read. The list methods read pages (of 200 when the query names no `size`) until a short
page, the reported total, `maxItems`, or that cap, and report `truncated: true` when the read
stopped before the last page. "The list ends here" and "the read stopped here" are different
facts. The library allows a page only when `(page + 1) * size <= 1000` (10 pages at 100, 5 at
200); a page past that is refused before it is sent with `TicketmasterDeepPagingError` (on
`searchEvents`, `searchAttractions`, `searchVenues` and `searchVenuesNear`), so that no call is
spent on a request the API would refuse. A `page` that is not a whole number of at least 0 and a
`size` outside 1 to 200 are a `RangeError`. An event page that holds more records than were asked
for is cut to its size, and only the records that were kept count as read.

Narrow a query that hits the cap (a country, a date window, `upcomingOnly`) instead of paging
deeper.

## Behaviour and the provider rule behind it

- **Pacing and the throttle** follow the conservative per-second figure (2) and the gateway's
  429 answers; see [Rate limits](#rate-limits-quota-vs-throttle).
- **Event Content** is kept for hours and never answers a read past 24 hours, this library's
  ceiling for the terms' "reasonable periods"; see [Caching](#caching).
- **The deep-paging cap** is checked before sending; see [Paging](#paging).
- **`externalLinks.musicbrainz` is not a documented guarantee.** Many attractions have none. The
  identity match then falls back to the guarded name match.
- **`upcomingEventsTotal`** is treated as a ranking hint, not a count of music events (it is
  understood to span every source system and every segment); `countEventsByVenue` gives the
  number an event query would return.
- **Relevance near a point** is understood to be proximity-tiered: a large radius mostly returns
  the centre.
- **The venue index holds dead and duplicate records** of one hall. `dedupeTicketmasterVenues`
  merges venues with the same name, city, state and country (compared without case and
  diacritics) and keeps the record with the larger `upcomingEventsTotal`; a venue without a name
  or a city is kept as it is.
- **A single `locale`** was observed to lose venue names on events that cross ticketing systems;
  hence `'*'`.

Each of these degrades to a safe default when the behaviour changes (no match, no collapse, an
unknown throttle), never to a wrong positive.

## Caching

`ttl` (`TicketmasterTtlConfig`; every field is a duration in ms; `0` = fetched, never stored,
and for `maxStaleMs` no copy ever answers a failure):

| Field                 | Default | Covers                                                                                              |
| --------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `eventsMs`            | 3 h     | Event lists (by attraction, location, venue), event pages, venue counts, a keyword-fallback result. |
| `eventMs`             | 3 h     | A single event by id, its stored "gone", and how long an indexed event answers `getEvent`.          |
| `searchMs`            | 3 h     | Keyword searches (events, attractions, venues); held in instance memory only.                       |
| `attractionsMs`       | 7 d     | Attractions: `getAttraction` and the candidates behind `resolveAttraction`.                         |
| `attractionMissMs`    | 24 h    | An empty candidate list: an artist gains an attraction with a tour.                                 |
| `emptyArtistEventsMs` | 6 h     | An empty keyword-fallback result.                                                                   |
| `venuesMs`            | 6 h     | Venues: `searchVenuesNear` and `getVenue`. At most 24 hours.                                        |
| `maxStaleMs`          | 24 h    | How old a stored copy may be to answer a **failed** request. 24 hours is also the most.             |

```ts
import { createTicketmasterClient } from 'music-api-toolkit/ticketmaster';

const ticketmaster = createTicketmasterClient({
  apiKey: 'YOUR_TICKETMASTER_API_KEY',
  ttl: {
    eventsMs: 60 * 60 * 1000,
    eventMs: 30 * 60 * 1000,
    attractionMissMs: 6 * 60 * 60 * 1000,
    maxStaleMs: 12 * 60 * 60 * 1000,
  },
  onStale: ({ kind, ageMs }) => console.warn(`Ticketmaster: ${kind} answered from a copy ${ageMs} ms old`),
});

// A pull-to-refresh: the network, or the failure. Never a stored copy.
const fresh = await ticketmaster.getEventsByVenue('YOUR_VENUE_ID', { refresh: true, priority: 'high' });
console.log(fresh.events.length);
```

- **The default cache.** Without a `cache` option the client creates an in-memory cache of its
  own (core's `createMemoryCache`, at most 16 MiB) that drops an entry once it is past its TTL and
  older than `ttl.maxStaleMs`, so Event Content is not held in memory past the age it may be shown
  at.
- **The 24-hour ceiling.** The terms say not to cache or store Event Content "other than for
  reasonable periods in order to provide the service you are providing" and name no figure. 24
  hours is this library's ceiling for that phrase, not a number from the terms, exported as
  `TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS`. `eventsMs`, `eventMs`, `searchMs`,
  `emptyArtistEventsMs`, `venuesMs` and `maxStaleMs` above it throw `ConfigError`, and nothing the
  client holds answers a read past it. The ceiling bounds what **answers a read**; it is not a
  deletion timer. An expired entry stays in a cache you injected until that cache deletes it:
  with a persistent cache, delete expired entries (the reference adapter in
  [core.md](core.md#the-cache-contract) does, and sweeps).
- **Attractions and venues.** The terms describe Event Content as "event name, dates, times, venue
  name, and additional information such as Tickets, Attendees, Orders". They name the venue's name,
  so the library applies the ceiling to the whole venue record (`venuesMs`). They do not name
  attractions, and `attractionsMs` and `attractionMissMs` have no ceiling: the library reads an
  attraction record (an act's name, ids, classification, links, images and upcoming-event count) as
  not being Event Content. That is this library's reading, not the provider's statement; if you read
  the terms otherwise, set those two fields to 24 hours or less.
- `resolveAttraction` caches the **candidate list**, never the verdict, under the folded name
  ("Nova Lark" and "nova lark " share one entry). The matcher runs on every call with whatever
  identity you pass, so two same-name artists share one request and still get different answers.
  The keyword fallback is stored the same way: per name (and per `upcomingOnly`), before the genre
  rule, the scope cut and `maxItems`.
- **`staleOnError`** is the package-wide setting (core's
  [rule](core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy)); this client's
  default is `'reads'`: when the request of a read without `refresh` fails, a stored
  copy up to `ttl.maxStaleMs` old answers instead, a spent day quota included. `'never'` switches
  stale answers off; `'reads-and-refresh'` extends them to a failed `refresh`, which a copy still
  inside its TTL may then answer too. In every mode a copy never answers after a 401 or 403 (a
  rejected key) or an invalid call argument (`TypeError`, `RangeError`), and the age is checked on
  every read the copy answers, not only on the one that failed.
- A copy answers a failed read without `refresh` only once it is past its TTL (inside it no
  request is sent) and no older than `maxStaleMs`. With the defaults the attraction candidates
  (7 days) are therefore never answered stale; lower `attractionsMs` below `maxStaleMs` if you want
  that.
- **A stored miss never answers a failure.** A stored "nothing there" says nothing once the API
  cannot be asked: a stored `null` (a gone event, attraction or venue), an empty event list or
  page, an empty candidate list, an empty keyword-fallback result, an empty `searchVenuesNear`
  page and a `countEventsByVenue` tally that is zero for every venue all let the failure be thrown.
- **`onStale` is how you tell.** The answer of such a read has the shape of a fresh one, and
  several methods return a bare resource, `null` or a tally with no room for a flag, so the one
  signal for the whole module is the client's `onStale`. It is called before the read resolves,
  with core's `StaleAnswerEvent`: `provider` is `'ticketmaster'`; `kind` names what the stored
  answer holds, an open list: `'events:list'`, `'events:page'`, `'event'`, `'venue-counts'`,
  `'venues:near'`, `'venue'`, `'attraction'`, `'attraction-candidates'`,
  `'artist-keyword-events'`; `key` is the cache key; `error` is what the read would have rejected
  with; `ageMs` the copy's age. It is called once per failed request and once for every later read
  the same copy answers while the cache holds the failure; callers that joined one request share
  its one call, and a call that reads several stored answers (a list in chunks,
  `getEventsForArtist`) can report several. With a cache of your own it depends on that cache
  asking `staleIfError` for every such read, as the [cache contract](core.md#the-cache-contract)
  requires.
- **Keyword searches** (`searchEvents` and `listEvents` with a `keyword`, `searchAttractions`,
  `searchVenues`) live in a bounded memo of the instance (100 entries), never in the cache you
  passed, and are never answered stale: typed search terms would only churn a persistent store.
- A `getEventsByAttraction` call with more than 50 ids is stored per request of 50 ids. A failed
  one is absent, never stored as empty, and is asked again by the next call; when at least one
  request succeeded the call throws `TicketmasterIncompleteResultError`, when all failed the last
  failure itself. Every other list is one stored entry: a failed page of `listEvents`,
  `getEventsNear` or `getEventsByVenue` and a failed group of `countEventsByVenue` reject with the
  failure itself, and nothing partial is stored or returned.
- What changes an answer is part of its cache key: the query (with `extra`), the rounded
  coordinates, `locale`, the `images` selection, the collapse setting (venue counts) and a
  non-default `baseUrl` (without user name, query or fragment). The API key never appears in a
  key. The key's text is not public API.

**What the keys hold.** Keys of reads with `near` or `center` carry the rounded position (2
decimals by default, about 1.1 km), and the candidate and keyword-fallback keys carry the
artist's folded name. These entries are handed to an injected cache with the default `persist`
(kept), so a persistent cache stores them; `onStale` receives the same keys. Typed keyword
searches stay in instance memory. Treat a persistent cache, and any log of `onStale` events, as
data about what your users asked for.

### `cache: false` and `reset()`

With **`cache: false`** nothing is stored: no cache entry is written, and the client's own memory
(the search memo and the event index with its packages) keeps nothing either. Concurrent identical
calls still share one request. It follows that no failed request is answered from a stored copy
(`onStale` is never called), every `getEvent` is a request, and a `getEvent` answer carries no
`packages`.

**`reset()`** removes all stored Ticketmaster content the client can reach:

- its own memory: the event index with its packages, and the search memo;
- the cache: **every** entry of the client's own default cache, and the entries whose key starts
  with `ticketmaster:` of a cache you injected (through its `clear(prefixes)`, as the
  [cache contract](core.md#the-cache-contract) describes). Other modules' entries in a shared cache
  stay; another Ticketmaster client on the same cache loses its copies too.

The limiter and a quota block are kept. `reset()` returns at once: it does not wait for a
persistent store to finish deleting and does not report a failed delete. Call it while no read is
running: a request in flight still delivers its answer and, with an injected cache, stores it
again.

The terms ask you to remove Event Content within 24 hours when its owner asks. `reset()` drops
what the client and its cache hold; confirm that your store finished deleting. Copies you made
elsewhere (a database, a second cache, another process) are yours to remove.

### The event index

Events that arrive from the network in a list or page answer are indexed by id in the instance
(2,000 events at most), so a detail read after a list needs no request.

Its lifetime: an indexed event answers `getEvent` without a request for `ttl.eventMs` (3 hours by
default) from the moment the response that carried it arrived, the same lifetime as an event
fetched by id. After that it only ever answers a failed request, up to `ttl.maxStaleMs` (24
hours), and is dropped once past both. It lives in memory: it is gone with the process, with
`reset()`, and for the oldest entries beyond 2,000; it is never written to the cache you passed.
Lower `ttl.eventMs` if a detail view must not show an event status up to three hours old;
`getEvent(id, { refresh: true })` always asks.

The index is a store of Event Content like the cache and obeys the same rules:

- `getEvent` with `refresh` never reads it first: the request is sent, and its failure is thrown
  (under `staleOnError: 'reads-and-refresh'` the indexed event may answer that failure).
- When the request of a plain `getEvent` fails, the younger of the cached copy and the indexed
  event answers (not under `staleOnError: 'never'`): inside `ttl.maxStaleMs`, never after a
  rejected key (401 or 403). So a detail read does not go back to a status that a later list has
  replaced. `onStale` reports either with kind `'event'`. The default cache holds its copy for a few minutes
  without asking again; an answer from the index is not held, so each further `getEvent` in an
  outage sends its request first.
- Only answers from the network feed it, stamped with the time they were fetched. A list served
  from a stored copy says nothing new about its events, and an entry is replaced only by one
  fetched later.
- What is indexed is what the list returned: an event left out by `includeUndated: false` and an
  upsell listing folded into another event's `packages` are not indexed, and the events
  `countEventsByVenue` reads are not either. A `getEvent` answer from the network is.
- A 404 or 410 from the network removes the entry.

## Errors

The core classes (`ConfigError`, `HttpError`, `RateLimitError`, `TimeoutError`, `NetworkError`,
`ParseError`, `StalledError` and their base `MusicApiError`) and their guards are described in
[core.md](core.md#errors). The three `Ticketmaster…Error` classes and their guards come from this
module. Test with the guards (`isTicketmasterQuotaError(error)`, `isRateLimitError(error)`, …):
`instanceof` holds within one copy of the package only.

| Error                               | When                                                                                                                                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                       | An invalid configuration, when the factory runs (the list under [Configuration](#configuration)).                                                                                  |
| `TypeError`                         | A call argument of the wrong shape, before any request (the list below the table).                                                                                                 |
| `RangeError`                        | A call argument out of range, before any request (the list below the table).                                                                                                       |
| `TicketmasterQuotaError`            | The day quota is spent (extends `RateLimitError`; `resetAtMs`).                                                                                                                    |
| `RateLimitError`                    | A per-second or unclassified 429 that survived the re-sends, or a request refused unsent during the shared pause (`retryAfterMs`).                                                 |
| `TicketmasterDeepPagingError`       | A page past the deep-paging cap, refused before sending (extends `MusicApiError`; `size`, `page`).                                                                                 |
| `TicketmasterIncompleteResultError` | `getEventsByAttraction` with more than 50 ids, when some of its requests failed and at least one succeeded (`partial`, `failed`, `total`; `cause` is the last failure). See below. |
| `HttpError`                         | Any other non-ok status: 401 for a bad key, 400 for a bad parameter, 5xx after the last send. `code`: the gateway's `fault.detail.errorcode`, else the API's `errors[0].code`.     |
| `StalledError`                      | The stall breaker is open after requests in a row timed out or lost their connection; nothing was sent (`retryAfterMs`).                                                           |
| `TimeoutError`                      | No answer within `timeoutMs`, or (`queued: true`) no turn within `maxQueueMs`, unsent.                                                                                             |
| `NetworkError`, `ParseError`        | A failed connection; an ok answer that is not JSON or not a JSON object (never read as "gone" or as an empty list).                                                                |

Call arguments are checked before any request, on a read the cache answers too. `TypeError`:
options that are not an object, an unknown field in `retry` or `collapseUpsells`, a `priority` or
`ticket` of the wrong kind, a reserved or `~` name in `extra`, a blank id, an id list that is not
strings or is empty, an artist without a `name` string, a geo `unit` other than `'km'` or
`'miles'`. `RangeError`: a `size`, `page`, `maxItems`, `retry` figure or `maxQueueMs` out of range,
a geo circle outside its ranges, an invalid date (the message names the option).

`TicketmasterIncompleteResultError.partial` may be shown; the list it forms is never stored and must
not be kept as the list, because the missing part would read as "no events". No other method throws
it, and `getEventsForArtist` reads one attraction and never does.

The three module errors take `(message, options)`; the option types are
`TicketmasterQuotaErrorOptions` (`resetAtMs`, `url`, `code?`), `TicketmasterDeepPagingErrorOptions`
(`size`, `page`) and `TicketmasterIncompleteResultErrorOptions` (`partial`, `failed`, `total`),
each with core's `provider?` and `cause?`. Every error of this module carries
`provider: 'ticketmaster'`, and the messages the module writes itself start with `ticketmaster: `.

Error URLs are redacted to origin and path, log lines and callback payloads carry the path only,
and a `NetworkError`'s `cause` is a redacted summary of what `fetch` threw, never that object. The
key is also removed by value from text the library does not write (a rejection message, the
gateway's error code), in the spellings core's `redactText` knows (as written, percent-encoded,
base64); a key a server cut, re-cased or otherwise transformed is beyond what redaction can find
(see [core.md](core.md#errors)).

## Known limitations

- No cancellation: a read cannot be aborted once made; `maxQueueMs` bounds the wait before a
  request is sent, `timeoutMs` the request itself.
- The quota block, the shared pause and the limiter live in one instance: two processes or two
  instances on one key each learn of a spent budget with a request of their own.
- `countEventsByVenue` downloads full event pages to return numbers (see [Methods](#methods)).
- The upsell, add-on and tribute patterns and the genre rules are English, a starting selection.
- `ticketmasterEventStartMs` of a date-only event depends on the time zone of the process.

## Unverified against the live API

Taken from Ticketmaster's documentation, or observed, and not checked against a live response
here:

- the single-resource paths `/attractions/{id}.json` and `/venues/{id}.json`;
- 200 as the largest page `size`, which every drained list asks for (this is to be confirmed with
  a live key; if the API refuses it, the drain page goes back to 100);
- the `Rate-Limit-Over` header, and `Rate-Limit-Reset` carrying epoch ms;
- `near` is sent as `geoPoint=<latitude>,<longitude>`, the form observed in use; the API reference
  describes `geoPoint` as a geohash, and that form is not shipped;
- dates are sent in whole UTC seconds, assuming the API refuses fractional seconds;
- venue queries carry no `segmentId`, assuming the venue endpoint has none.
- the size of a page of 200 events (assumed: about a megabyte or more of JSON), and that the API
  has no parameter that limits the fields of an answer.

Observed behaviour and assumptions this module is built on, without a documented guarantee:

- the 429 classification by the gateway's fault code (`fault.detail.errorcode` ending in
  `…SpikeArrestViolation` or `…QuotaViolation`), observed;
- the per-second policy smooths per sub-second slice, so a full window fired back to back is
  rejected although the count is in budget (the reason for `minIntervalMs`), observed;
- the rate-limit counter is kept per key, so a reading covers every process and device that uses
  it, assumed;
- a request for a page past the deep-paging cap is answered with a 400 that still counts against
  the day quota (the reason such a page is refused before sending), and every re-send counts as a
  call, assumed;
- the Discovery API's own error body as an `errors` list whose first entry's `code` names the
  error (`HttpError.code` reads it when the gateway's `fault.detail.errorcode` is absent or empty),
  assumed;
- any 404 or 410 on a single-resource path is read as "gone" (`null`, stored): a wrong path in a
  custom `baseUrl` would make every such read answer `null`, assumed;
- a single `locale` loses venue names on events that cross ticketing systems, observed;
- `upcomingEventsTotal` spans every source system and segment, assumed;
- relevance order near a point is proximity-tiered, assumed;
- a plausible day-quota reset is at most 25 hours out, assumed.

## Terms

As read on 2026-12-09 from the documents linked below. This is a summary, not legal advice, and
nothing here says that a particular use is permitted.

The [Ticketmaster API Terms of Use](https://developer.ticketmaster.com/support/terms-of-use/)
(last updated 2023-06-27) say, next to what this library does about it:

- **Your own key.** The licence is "non-sublicenseable, non-transferable", and selling or
  sublicensing access is ruled out. Every user of this library registers their own API key; the
  library ships none.
- **Caching.** Do not "Cache or store any Event Content other than for reasonable periods in order
  to provide the service you are providing." The library's defaults are hours, and it refuses an
  Event Content TTL or a stale window above 24 hours; that figure is its own ceiling, not one from
  the terms. A persistent cache you inject keeps what it is given until it deletes it.
- **Removal.** Event Content is to be removed within 24 hours when its owner asks. `reset()` drops
  what the client and its cache hold.
- **No replacement.** No application that "replicates or attempts to replace the unique essential
  user experience of Ticketmaster.com or the Ticketmaster apps". The library has no purchase flow
  and carries the event `url` through.
- **Images.** The API is not to be used as "a generic image hosting service". The library passes
  image URLs through as the API sends them, with the `attribution` credit line when the API
  supplies one.
- **User-driven calls.** Ticketmaster may "rate limit or block applications that make a large
  number of calls to the API that are not primarily in response to direct user actions." Keep
  `priority: 'low'` work small.
- **Privacy.** An application must disclose its data practices in a privacy policy. A location
  you pass as `near` reaches the provider, rounded (`coordinateDecimals`), and is part of cache
  keys (see [Caching](#caching)).

Ticketmaster's developer documentation, not the terms, gives the default quota of 5,000 calls a
day and the per-second figure, stated as 5 in the getting-started text and 2 in the FAQ; the
library defaults to 2.

This library is unofficial: it is not affiliated with, endorsed or sponsored by Ticketmaster or
Live Nation. Ticketmaster is a trademark of its owner. Other names are trademarks of their
respective owners.

## Exports

Everything `music-api-toolkit/ticketmaster` exports (the root entry re-exports the same names).

### Factory

- `createTicketmasterClient`: `(config: TicketmasterClientConfig) => TicketmasterClient`; throws
  `ConfigError` for an invalid configuration.

### Client type

- `TicketmasterClient`: the object the factory returns; its methods are listed under
  [Methods](#methods).

### Config and option types

- `TicketmasterClientConfig`: the factory's options ([Configuration](#configuration)).
- `TicketmasterRateLimitConfig`: `rateLimit`: pacing and the least pause after a 429.
- `TicketmasterRetryConfig`: `retry`: how often one request is sent, and the shared pause after a
  throttle answer.
- `TicketmasterTtlConfig`: `ttl`: the lifetimes per kind of answer, and `maxStaleMs`.
- `TicketmasterGenreRules`: `genreRules`: the word lists of the same-name guard.
- `TicketmasterArtistGenreSource`: `getArtistGenres`: `(artist) => readonly string[]`, or a promise
  of it.
- `TicketmasterCollapseUpsellOptions`: `upsellPattern`, `addOnPattern`, `dropOrphanAddOns` for the
  upsell collapse.
- `TicketmasterImageSelection`: `'all'`, `'none'` or a list of `TicketmasterPickImageOptions`.
- `TicketmasterPickImageOptions`: width band (`minWidth`, `maxWidth`), `ratio`, `prefer`,
  `excludeFallback` and `outOfBand` of one image pick.
- `TicketmasterReadOptions`: `refresh`, `priority`, `retry`, `ticket` and `maxQueueMs`, accepted by
  every read.
- `TicketmasterRetryOverride`: a read's own `retry` bounds: `attempts`, `throttleAttempts`,
  `maxDelayMs`, each capped by the client's.
- `TicketmasterListOptions`: read options plus `maxItems`, `collapseUpsells`, `includeUndated`.
- `TicketmasterAttractionEventsOptions`: list options plus `near`, `countryCode`, `upcomingOnly`
  (`getEventsByAttraction`).
- `TicketmasterArtistEventsOptions`: those plus `keywordFallback` (`getEventsForArtist`).
- `TicketmasterNearEventsOptions`: list options plus `sort`, `upcomingOnly` (`getEventsNear`).
- `TicketmasterVenueEventsOptions`: list options plus `sort`, `upcomingOnly` (`getEventsByVenue`).
- `TicketmasterAttractionSearchOptions`: read options plus `size`, `page`, `segmentId`
  (`searchAttractions`).
- `TicketmasterVenueSearchOptions`: read options plus `size`, `page`, `countryCode`, `sort`
  (`searchVenues`, `searchVenuesNear`).
- `TicketmasterEventQuery`: the query of `searchEvents` and `listEvents`.
- `TicketmasterEventSort`: the `sort` values of an events query (`'date,asc'`, `'relevance,desc'`,
  …).
- `TicketmasterGeoCircle`: `{ latitude, longitude, radius, unit? }`.
- `TicketmasterDistanceUnit`: `'km' | 'miles'`.
- `TicketmasterArtistRef`: the asking artist: `name`, `mbid?`, `genres?`, `attractionId?`, `ids?`.
- `TicketmasterGenreLabels`: what the genre helpers accept: a list of labels that may hold `null` or
  `undefined`, or `undefined`.

### Result types

- `TicketmasterEvent`: one event in the neutral model.
- `TicketmasterEventStart`: `event.start`: instant, venue day, the undated and date-only flags.
- `TicketmasterEventStatus`: `'onsale' | 'offsale' | 'canceled' | 'postponed' | 'rescheduled'`.
- `TicketmasterEventAttraction`: one lineup entry of an event.
- `TicketmasterEventVenue`: the venue as embedded in an event.
- `TicketmasterEventPackage`: one upsell listing folded onto a standard event.
- `TicketmasterClassification`: `segment?`, `genre?`, `subGenre?`.
- `TicketmasterPriceRange`: `type?`, `currency`, `min`, `max`.
- `TicketmasterImage`: `url`, `width?`, `height?`, `ratio?`, `fallback?`, `attribution?`.
- `TicketmasterAttraction`: an attraction with its `mbids`, `externalLinks?` and
  `upcomingEventsTotal?`.
- `TicketmasterVenue`: a venue resource: the event venue's fields plus `id`, `images`,
  `upcomingEventsTotal?`.
- `TicketmasterPage`: `{ items, page }`: one page of a search.
- `TicketmasterPageInfo`: `size`, `number`, `totalElements`, `totalPages`.
- `TicketmasterEventList`: `{ events, total?, truncated }`: a drained list.
- `TicketmasterVenueEventCounts`: `{ counts, truncated }`: the answer of `countEventsByVenue`.
- `TicketmasterAttractionMatch`: `{ attraction, matchedBy }`: the answer of `resolveAttraction`.
- `TicketmasterArtistEvents`: `{ match, source, events, truncated }`: the answer of
  `getEventsForArtist`.
- `TicketmasterQuotaSnapshot`: one reading of the `Rate-Limit*` headers (`resetAtMs`, `observedAtMs`
  in epoch ms).
- `TicketmasterRateLimitEvent`: the payload of `onRateLimit`.

### Helpers

- `isSameTicketmasterArtistName`: `(attractionName, artistName)`: equal after folding case,
  diacritics and outer white space, a leading "the" ignored.
- `isTicketmasterTributeAct`: `(attractionName, artistName, pattern?)`: the attraction name matches
  the tribute pattern and the artist's does not; `null` as pattern recognises none.
- `isTicketmasterNamesakeEvent`: `(event, artistName, artistGenres, genreRules?)`: every lineup
  entry of that name conflicts with the artist's genres.
- `ticketmasterGenresConflict`: `(artistGenres, ticketmasterGenres, rules?)`: the same-name guard.
- `collapseTicketmasterUpsells`: `(events, options?)`: the upsell collapse as a pure function;
  returns a new array.
- `isTicketmasterUpsellName`: `(name, pattern?)`: whether an event name bills an upsell.
- `ticketmasterPackageLabel`: `(name, pattern?)`: the short label of a package listing ("VIP
  Packages").
- `pickTicketmasterImage`: `(images, options?)`: one image for a slot of a known width, or
  `undefined`.
- `ticketmasterEventStartMs`: `(event)`: the start as epoch ms; `NaN` for an undated event.
- `compareTicketmasterEventsByStart`: a comparator: ascending by venue day and wall time, undated
  events last.
- `ticketmasterDistanceKm`: `(a, b)`: great-circle distance in kilometres between two
  `{ latitude, longitude }` points.
- `dedupeTicketmasterVenues`: `(venues)`: merges venue records with the same name, city, state and
  country.

### Constants

- `TICKETMASTER_MUSIC_SEGMENT_ID`: the Discovery API's "Music" segment id, the default `segmentId`.
- `TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS`: 24 hours: this library's ceiling for how old Event
  Content may be when it answers a read.
- `TICKETMASTER_MAX_COORDINATE_DECIMALS`: 6: the most `coordinateDecimals` may be.
- `TICKETMASTER_DEFAULT_GENRE_RULES`: the default `genreRules`: English genre names, a starting
  selection.
- `TICKETMASTER_TRIBUTE_PATTERN`: the default `tributePattern`: English and French billing habits of
  tribute and cover acts, a starting selection.
- `TICKETMASTER_UPSELL_PATTERN`: the default pattern that marks an upsell listing by name.
- `TICKETMASTER_ADDON_PATTERN`: the default pattern of listings that are never a standalone ticket.

### Errors

- `TicketmasterQuotaError`: the day quota is spent; extends `RateLimitError`, carries `resetAtMs`.
- `TicketmasterQuotaErrorOptions`: its constructor options.
- `TicketmasterDeepPagingError`: a page past the deep-paging cap, refused before sending; carries
  `size`, `page`.
- `TicketmasterDeepPagingErrorOptions`: its constructor options.
- `TicketmasterIncompleteResultError`: some requests of a `getEventsByAttraction` list failed;
  carries `partial`, `failed`, `total`.
- `TicketmasterIncompleteResultErrorOptions`: its constructor options.
- `isTicketmasterQuotaError`, `isTicketmasterDeepPagingError`, `isTicketmasterIncompleteResultError`: guards
  for the three errors that hold across copies of the package.
