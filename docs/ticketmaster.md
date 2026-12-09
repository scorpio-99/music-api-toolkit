# ticketmaster

```ts
import { createTicketmasterClient } from 'music-api-toolkit/ticketmaster';
```

A typed client for the Ticketmaster Discovery API v2: concerts, attractions (Ticketmaster's word
for an artist or act) and venues. Its centrepiece is finding the right attraction for an artist:
by MusicBrainz id when the attraction carries one, and by a guarded name match otherwise.

What it is not: there is no purchase flow, no inventory or availability, and no Partner API. An
event links to its Ticketmaster page (`event.url`) for the purchase.

## Usage: MusicBrainz id → attraction → events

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
`maxItems` on the attraction paths; on the keyword path, a search with more hits than the one page
that was read, or a list cut to `maxItems`.

Once you have a match, keep `match.attraction.id` and pass it as `artist.attractionId` next time:
that skips the resolve (`result.match` is then `null`, the id is yours already). Keep matches; ask
again later for misses. `null` means "no trustworthy match now", and an artist gains an attraction
when a tour is announced.

## Artist matching

`resolveAttraction(artist)` searches attractions by the artist's name (one request, 50
candidates) and then decides, as a pure function (`matchTicketmasterAttraction`). An empty name resolves to
`null` without a request; a missing or malformed `artist.mbid` is ignored, not an error.

1. **Identity.** The first candidate whose MusicBrainz ids (`externalLinks.musicbrainz`) contain
   `artist.mbid` wins outright, before any name or genre rule. A namesake's attraction never
   carries the right id.
2. **Name tiers.** Otherwise, among the remaining candidates: exact name (case, diacritics and a
   leading "the" ignored), then name prefix, then name contains. The first non-empty tier decides;
   inside it the candidate with the most upcoming events wins (the touring act, not an inactive
   namesake).
3. **No match.** `null`. Never the first candidate: a wrong pick, once kept, delivers another
   artist's tour.

A candidate is excluded from the name tiers when

- it is a **tribute or cover act** of the artist (its name carries a tribute marker and the
  artist's own name does not);
- it **provably is another artist**: you passed an `mbid`, the candidate carries MusicBrainz ids
  and none is yours;
- its genres **conflict** with the artist's (the same-name guard).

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

| Field          | Meaning                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `name`         | Required.                                                                                      |
| `mbid`         | MusicBrainz artist id. Enables the identity match.                                             |
| `genres`       | Genres of this artist when you already have them; a non-empty list skips `getArtistGenres`.    |
| `attractionId` | A known attraction id: skips the resolve entirely.                                             |
| `ids`          | Opaque ids handed through to `getArtistGenres` (a catalog id, a Wikidata id); never read here. |

The pure function takes the candidates, the artist, the artist's genres and, optionally, genre
rules: `matchTicketmasterAttraction(candidates, artist, artistGenres, genreRules?)`.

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
    const qid = artist.ids?.wikidata;
    if (qid === undefined) return [];
    const genres = await wikidata.getGenres(qid, { languages: ['en'] });
    return genres.map((genre) => genre.label);
  },
});

const result = await ticketmaster.getEventsForArtist({
  name: 'Nova Lark',
  ids: { wikidata: 'Q1000001' }, // the artist's Wikidata item, from the identity bridge
});
```

The conflict rule (`ticketmasterGenresConflict`) is deliberately narrow. It rejects only when

- both sides carry genre labels (missing data is unknown, not a mismatch),
- the **artist** side holds at least one discriminative genre; by default: hip-hop, rap, jazz,
  classical, opera, K-pop, J-pop, Latin, reggaeton, reggae, country, metal, electronic, dance,
  EDM, house or techno,
- and the two sides share no token after normalisation. Related families are grouped; by default:
  rap / hip-hop / grime / drill; R&B / soul / funk; dance / electronic / EDM / house / techno /
  dubstep; Latin / reggaeton; folk / songwriter / singer; metal / hardcore.

An artist filed only under umbrella genres (pop, rock, alternative, indie, folk,
singer/songwriter) is never rejected: Ticketmaster files acts under them freely, and a rule that
let any non-overlap reject would remove a real artist's only attraction. The attraction side is
its classification's genre and sub-genre.

Without `getArtistGenres` and without `artist.genres` the guard has no signal and never rejects.
When `getArtistGenres` rejects, `resolveAttraction` rejects too: a name-only pick made without
the guard is exactly the wrong answer a caller would keep. An empty answer degrades to name-only.

### Genre rules

The word lists behind the guard are `TICKETMASTER_DEFAULT_GENRE_RULES` (`TicketmasterGenreRules`):

| Field                   | Meaning                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| `discriminativeMarkers` | The only genres allowed to reject: text looked for inside an artist label.                               |
| `aliasGroups`           | Families that providers split differently: any word of a group matches any other word of the same group. |
| `stopWords`             | Words that say nothing about a genre and never count as shared (default: music, and, the, a, de, la).    |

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
    // "Klassik" may reject, and it shares a token with Ticketmaster's "Classical".
    discriminativeMarkers: [...TICKETMASTER_DEFAULT_GENRE_RULES.discriminativeMarkers, 'klassik'],
    aliasGroups: [...TICKETMASTER_DEFAULT_GENRE_RULES.aliasGroups, ['klassik', 'classical']],
  },
});

const match = await ticketmaster.resolveAttraction({ name: 'Nova Lark', genres: ['Klassik'] });
console.log(match?.attraction.name);
```

Labels are compared lower-cased with diacritics removed and split into words; single letters are
dropped. The exported helpers (`ticketmasterGenresConflict`, `ticketmasterGenresOverlap`,
`hasTicketmasterDiscriminativeGenre`, `matchTicketmasterAttraction`, `isTicketmasterNamesakeEvent`)
take the same rules as an optional last argument.

### The keyword fallback

When no attraction resolves, `getEventsForArtist` searches events by keyword (one request of 50, or of the
client's `keywordFallbackPageSize`, `sort: 'date,asc'`; upcoming events only unless you pass `upcomingOnly: false`) and keeps only
what is safe:

- events with the artist's name in their **lineup** (the keyword search also matches titles,
  venues and descriptions);
- not a namesake's event: an event whose every lineup entry of that name conflicts with the
  artist's genres is dropped (`isTicketmasterNamesakeEvent`);
- inside your scope: the keyword search is worldwide, so `near` (when given, else `countryCode`)
  is applied to the results. An event without coordinates cannot prove it is in range and is
  dropped under `near`.

Only that one page is read; `keywordFallbackPageSize` (a whole number from 1 to 200, the API's
largest page) sets how many events it asks for, and is part of the stored entry's key. The result is sorted with `compareTicketmasterEventsByStart`, then cut
to `maxItems` when you passed one (a whole number of at least 1), so what stays are the next
shows. `result.truncated` is `true` when the page came back full, when the API reported more hits
than the page holds, or when `maxItems` cut the list. `collapseUpsells` and `includeUndated` apply
as on every list. When `getArtistGenres` rejects on this path only (the resolve did not need it),
the namesake rule runs without genres instead of failing the fallback.

Switch it off with `keywordFallback: false`.

## Configuration

`createTicketmasterClient(config)` takes a `TicketmasterClientConfig`. `FetchLike`, `Cache` and
`Logger` are types of the core module (`music-api-toolkit/core`, or the package root).

| Option                    | Default                                           | Meaning                                                                                                                                                                                                                                                                   |
| ------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`                  | required                                          | Your own Discovery API key; the library ships none. Sent as the `apikey` query parameter and nowhere else.                                                                                                                                                                |
| `fetch`                   | platform `fetch`                                  | Any `FetchLike`.                                                                                                                                                                                                                                                          |
| `cache`                   | an in-memory cache of the client's own            | A `Cache`, or `false`: nothing is stored, neither in a cache nor in the client's own memory (search memo, event index, package memo). See [Caching](#caching).                                                                                                            |
| `logger`                  | silent                                            | A `Logger` (`{ debug, warn }`). A logger that throws never fails a read.                                                                                                                                                                                                  |
| `now`                     | `Date.now`                                        | The clock every age and every "upcoming" filter is read from, epoch ms. The pacing of requests and the quota block are not on it: those waits are measured on the runtime's own clocks.                                                                                   |
| `baseUrl`                 | `'https://app.ticketmaster.com/discovery/v2'`     | Trailing slashes are dropped. A non-default root is part of every cache key.                                                                                                                                                                                              |
| `locale`                  | `'*'`                                             | Discovery `locale`. With a single locale, venues of events that cross ticketing systems come back without a name.                                                                                                                                                         |
| `segmentId`               | `TICKETMASTER_MUSIC_SEGMENT_ID`                   | Segment every events and attractions query is pinned to. `null` removes the pin (sports, theatre, film).                                                                                                                                                                  |
| `timeoutMs`               | `15000`                                           | Per request, body read included; a positive number.                                                                                                                                                                                                                       |
| `rateLimit`               | see [Rate limits](#rate-limits-quota-vs-throttle) | `TicketmasterRateLimitConfig`.                                                                                                                                                                                                                                            |
| `retry`                   | see [Rate limits](#rate-limits-quota-vs-throttle) | `Partial<TicketmasterRetryConfig>`: when one request is sent again. Every re-send is one more call to the API.                                                                                                                                                            |
| `ttl`                     | see [Caching](#caching)                           | `Partial<TicketmasterTtlConfig>`, `maxStaleMs` included. The fields that hold Event Content are refused above 24 hours.                                                                                                                                                   |
| `coordinateDecimals`      | `2`                                               | Decimal places coordinates are rounded to, in the request and in the cache key (about 1.1 km). A whole number from 0 to 6 (`TICKETMASTER_MAX_COORDINATE_DECIMALS`).                                                                                                       |
| `collapseUpsells`         | `true`                                            | Fold upsell / VIP sibling listings into their standard event. `false`, or `TicketmasterCollapseUpsellOptions`.                                                                                                                                                            |
| `images`                  | `'all'`                                           | Which images a resource keeps (`TicketmasterImageSelection`): `'all'`, `'none'`, or a list of picks (`TicketmasterPickImageOptions`), one kept image per pick. Part of the cache key.                                                                                     |
| `genreRules`              | `TICKETMASTER_DEFAULT_GENRE_RULES`                | `Partial<TicketmasterGenreRules>`: the word lists of the same-name guard. English genre names by default; see [Genre rules](#genre-rules).                                                                                                                                |
| `getArtistGenres`         | none                                              | Genres of the asking artist, for the same-name guard.                                                                                                                                                                                                                     |
| `onQuota`                 | none                                              | Called with a `TicketmasterQuotaSnapshot` for every response that carries a usable rate-limit reading.                                                                                                                                                                    |
| `onRateLimit`             | none                                              | Called with a `TicketmasterRateLimitEvent` for every 429, after classification, before any re-send or throw.                                                                                                                                                              |
| `onStale`                 | none                                              | Called with a `TicketmasterStaleEvent` every time a read is answered from a stored copy because its request failed. See [Caching](#caching).                                                                                                                              |
| `staleOnError`            | `'reads'`                                         | `'never' \| 'reads' \| 'reads-and-refresh'` (`StaleOnError`, from `music-api-toolkit/core`): which failed requests a stored copy may answer. `'reads'`: reads without `refresh`. `'reads-and-refresh'`: a failed `refresh` too. `'never'`: none. See [Caching](#caching). |
| `keywordFallbackPageSize` | `50`                                              | Events the keyword fallback of `getEventsForArtist` asks for in its one request. A whole number from 1 to 200. See [The keyword fallback](#the-keyword-fallback).                                                                                                         |

An invalid configuration throws `ConfigError` (from `music-api-toolkit/core`) when the factory
runs:

- no `apiKey`;
- an option the client does not read, at the top level or inside `rateLimit`, `retry`, `ttl`,
  `genreRules` or a `collapseUpsells` object (a misspelt name would otherwise leave its default in
  force silently);
- a `fetch` that is not a function, or no `fetch` option on a runtime without a global `fetch`;
- a `now` that is not a function;
- a `timeoutMs` that is not a positive number;
- a `rateLimit.maxPerSecond` that is not a positive integer; a negative or non-finite
  `rateLimit` duration;
- a `retry.attempts` or `retry.throttleAttempts` that is not a whole number of at least 1; a
  negative or non-finite `retry` delay;
- a negative or non-finite `ttl` field; `ttl.eventsMs`, `ttl.eventMs`, `ttl.searchMs`,
  `ttl.emptyArtistEventsMs`, `ttl.venuesMs` or `ttl.maxStaleMs` above 24 hours;
- a `staleOnError` that is not one of its three values;
- a `keywordFallbackPageSize` that is not a whole number from 1 to 200;
- a `coordinateDecimals` that is not a whole number from 0 to 6;
- a `genreRules` that is not an object, or a list in it that is not an array of strings.

The callbacks (`onQuota`, `onRateLimit`, `onStale`) may be `async`. What one throws, or what a
promise it returns rejects with, is logged (`warn`) and never fails a read.

Create one client per key and process: every instance has its own limiter, quota state and session
memory, and several instances together overrun the key's per-second budget.

Options every call accepts (`TicketmasterReadOptions`):

| Option     | Default      | Meaning                                                                                                                                                                                                                                                       |
| ---------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refresh`  | `false`      | Go to the network. The stored copy is replaced only on success; a failure surfaces (with `staleOnError: 'reads-and-refresh'` a stored copy may answer it).                                                                                                    |
| `priority` | `'normal'`   | `TicketmasterRequestPriority`: `'high'`, `'normal'` or `'low'`; any other value rejects with `TypeError` when the request is about to be sent. See below.                                                                                                     |
| `retry`    | the client's | `TicketmasterRetryOverride`: this call's own bounds on re-sends, `{ attempts?, throttleAttempts?, maxDelayMs? }`. Each is capped by the client's `retry` figure of the same name: a call can ask for fewer sends or shorter waits, never for more. See below. |

A waiting request is served before every waiting request of a lower lane, in arrival order within
one: `'high'` for what a person is looking at, `'low'` for work nobody is waiting on. The lanes
share the one per-second budget.

`retry` on a call is for a read a person is waiting on, which should fail fast where background
work may wait out a throttle: `{ attempts: 1, throttleAttempts: 1 }` sends the request once and
surfaces its first 429 or 5xx; `maxDelayMs` shortens the wait before a re-send (a `Retry-After`
above it is not waited out; the failure surfaces). It applies to every request the call sends. A
value that is not a whole number of at least 1 (`maxDelayMs`: a number of at least 0) rejects with
`RangeError`, a `retry` that is not an object with `TypeError`, before any request. A call that
joins a request already in flight shares that request and its bounds.

`refresh` goes to the network in every mode. With the default `staleOnError: 'reads'` a failed
refresh rejects with the failure and is never answered from a stored copy, `getEvent` and its
event index included; only a read **without** `refresh` may be answered from a stored copy when
its request fails, under the rules in [Caching](#caching). With `'reads-and-refresh'` a failed
refresh is answered under the same rules; with `'never'` nothing is. A refresh that arrives while
a plain read of the same key is in flight shares that request, and under `'reads'` not a stored
answer that stood in for its failure. One method narrows
what `refresh` covers: `getEventsForArtist` re-reads the events, not the attraction candidates
(see [Methods](#methods)).

## Methods

`TicketmasterClient`:

| Method                                   | Returns                                    | Notes                                                                                                                        |
| ---------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `searchEvents(query, options?)`          | `TicketmasterPage<TicketmasterEvent>`      | One page of `/events` (`query.page`), in the API's order, with the client's upsell collapse.                                 |
| `listEvents(query, options?)`            | `TicketmasterEventList`                    | Reads pages until a short one, the reported total, `maxItems`, or the deep-paging cap.                                       |
| `getEventsByAttraction(ids, options?)`   | `TicketmasterEventList`                    | Events of one or many attractions (upcoming by default); ids are folded into requests of 50. Sorted by start.                |
| `getEventsNear(center, options?)`        | `TicketmasterEventList`                    | Default: one request of 100 (`maxItems: 100`), `sort: 'relevance,desc'`, `upcomingOnly: false`.                              |
| `getEventsByVenue(venueId, options?)`    | `TicketmasterEventList`                    | Default `sort: 'date,asc'`, `upcomingOnly: false`.                                                                           |
| `getEvent(id, options?)`                 | `TicketmasterEvent \| null`                | `null` means gone (404 / 410) and nothing else. See [The event index](#the-event-index).                                     |
| `countEventsByVenue(venueIds, options?)` | `TicketmasterVenueEventCounts`             | `{ counts, truncated }`: upcoming events per venue, counted from `/events` with the client's upsell collapse. See below.     |
| `searchAttractions(keyword, options?)`   | `TicketmasterPage<TicketmasterAttraction>` | `TicketmasterAttractionSearchOptions`: `size` (1 to 200, default 20), `page`, `segmentId`.                                   |
| `getAttraction(id, options?)`            | `TicketmasterAttraction \| null`           | `null` for 404 / 410 only; a malformed body is a `ParseError`.                                                               |
| `searchVenues(keyword, options?)`        | `TicketmasterPage<TicketmasterVenue>`      | `TicketmasterVenueSearchOptions`: `size` (default 20), `page`, `sort`, `countryCode` (biases the ranking toward one market). |
| `getVenuesNear(center, options?)`        | `TicketmasterPage<TicketmasterVenue>`      | The same options; default `sort: 'relevance,desc'`.                                                                          |
| `getVenue(id, options?)`                 | `TicketmasterVenue \| null`                | `null` for 404 / 410 only; a malformed body is a `ParseError`.                                                               |
| `resolveAttraction(artist, options?)`    | `TicketmasterAttractionMatch \| null`      | See [Artist matching](#artist-matching).                                                                                     |
| `getEventsForArtist(artist, options?)`   | `TicketmasterArtistEvents`                 | Resolve, then events; else the keyword fallback. `refresh` re-reads the events, not the attraction candidates.               |
| `getQuota()`                             | `TicketmasterQuotaSnapshot \| null`        | The last reading of the rate-limit headers in this instance.                                                                 |
| `quotaBlockedUntil()`                    | `number`                                   | Epoch ms until which the instance refuses calls after a spent day quota, else 0.                                             |
| `reset()`                                | `void`                                     | Removes all stored Ticketmaster content this client can reach. See [`reset()`](#cache-false-and-reset).                      |

The three single-resource reads also resolve `null` for an ok response whose body is not a JSON
object. Every other failure throws.

A `TicketmasterPage<T>` is `{ items, page }` with `page` a `TicketmasterPageInfo`
(`size`, `number`, `totalElements`, `totalPages`). A `TicketmasterEventList` is
`{ events, total?, truncated }`: `total` is `page.totalElements` of the first response (before the
collapse and the de-duplication) when the API reported it, `truncated` says that the deep-paging
cap or `maxItems` stopped the read before the last page.

List options (`TicketmasterListOptions`, on every method that returns a `TicketmasterEventList`,
and on `getEventsForArtist`):

| Option            | Default                      | Meaning                                                                                                                                                                                                                  |
| ----------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxItems`        | drain to the deep-paging cap | Stop after this many items: a whole number of at least 1 (`RangeError` otherwise). Whole pages are read: of `min(maxItems, 100)` items when the query names no `size`, so up to 100 the answer holds at most `maxItems`. |
| `collapseUpsells` | the client's                 | Per-call override: `true`, `false` or `TicketmasterCollapseUpsellOptions`.                                                                                                                                               |
| `includeUndated`  | `true`                       | Keep events that have no date yet (they come last).                                                                                                                                                                      |

- `getEventsByAttraction` takes `TicketmasterAttractionEventsOptions`: the list options plus
  `near`, `countryCode` and `upcomingOnly` (default `true`). It reads pages of 100, and `maxItems`
  applies per request of 50 ids.
- `getEventsForArtist` takes `TicketmasterArtistEventsOptions`: those, plus `keywordFallback`
  (default `true`). `upcomingOnly` and `maxItems` hold on the keyword fallback as well; there
  `maxItems` is an exact cut.
- `getEventsNear` takes `TicketmasterNearEventsOptions`: the list options plus `sort` and
  `upcomingOnly` (default `false`); `maxItems` defaults to 100.
- `getEventsByVenue` takes `TicketmasterVenueEventsOptions`: the list options plus `sort` and
  `upcomingOnly` (default `false`).

A geo circle (`TicketmasterGeoCircle`) is `{ latitude, longitude, radius, unit? }` with `unit` a
`TicketmasterDistanceUnit` (`'km'`, the default, or `'miles'`). The radius is rounded to a whole
number of at least 1.

`getEventsForArtist` with `refresh` re-reads the events only: which attraction an artist is does
not change with a pull, and re-reading the candidates would cost one more request per artist. Its
resolve step is a plain read, so a failed candidates request may be answered from a stored copy
(and reported through `onStale`) inside such a call. Call
`resolveAttraction(artist, { refresh: true })` to re-read the candidates.

`countEventsByVenue` counts **upcoming** events (start at or after the moment of the request): the
number `getEventsByVenue(id, { upcomingOnly: true })` would return, not the venue's
`upcomingEventsTotal`. Every asked id has an entry in `counts`, 0 for a venue without events. The
ids are read in groups of 15; `truncated` is `true` when the deep-paging cap ended the read of at
least one group, and the tallies are then lower bounds. A failed group rejects the whole call with
the failure itself.

`TicketmasterEventQuery` (for `searchEvents` and `listEvents`): `keyword`, `attractionId`,
`venueId` (one id or a list), `near`, `countryCode`, `startDateTime`, `endDateTime` (a `Date` or
epoch ms), `upcomingOnly` (shorthand for `startDateTime` = now; ignored when `startDateTime` is
given), `sort` (a `TicketmasterEventSort`), `size` (1 to 200, default 100; on a list read with
`maxItems` and no `size`, `min(maxItems, 100)`), `page` (read by `searchEvents` only), `segmentId`,
and `extra`.

`extra` carries documented parameters the type does not model (`classificationName`, `dmaId`, …)
and is part of the cache key. The names the client writes itself are **reserved**, in any casing:
`apikey`, `size`, `page`, `locale`, `segmentId`, `sort`, `keyword`, `attractionId`, `venueId`,
`geoPoint`, `latlong`, `radius`, `unit`, `countryCode`, `startDateTime` and `endDateTime`. An
`extra` that names one, has an empty name or a value that is not a string, throws `TypeError`:
through `extra`, `size` and `page` would pass the deep-paging check unseen and `apikey` would
replace the key. Use the typed field instead.

Bad call arguments are plain errors, not `ConfigError`: a call rejects with `TypeError` for a
reserved `extra` name, with `RangeError` for a geo circle (`near`, `center`) whose latitude,
longitude or radius is not a finite number, and with `RangeError` for a `maxItems` that is not a
whole number of at least 1 (one rule for every method that takes it; nothing is rounded, and no
request is sent).

**Order.** Every list answer puts undated events last. A list read with `sort: 'date,asc'`
(`getEventsByVenue` by default, `listEvents` when you ask for it), every `getEventsByAttraction`
answer and the keyword fallback are sorted with `compareTicketmasterEventsByStart`: the server's
date order places a date-only event by its own reading of the day. Any other sort keeps the
server's order among the dated events. `searchEvents` returns the page as the API ordered it.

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

## The event model

Results are a neutral, JSON-serialisable model (`TicketmasterEvent`), not the raw API shape. The
raw types (`TicketmasterRawEvent`, …) and the transforms (`toTicketmasterEvent`, …) are exported
for callers that hold raw payloads; both are listed under [Exports](#exports).

### Dates, and undated events

`event.start` is a `TicketmasterEventStart`:

| Field                    | Meaning                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `start.dateTime`         | UTC instant. Present only when the API has a start time.                                              |
| `start.localDate`        | The **venue's** calendar day, `YYYY-MM-DD`. Every calendar-day decision reads this first.             |
| `start.localTime`        | Venue-local wall time, `HH:mm:ss`.                                                                    |
| `start.dateUndetermined` | No day yet: the API flags `dateTBA` or `dateTBD`, or sends neither `dateTime` nor `localDate`.        |
| `start.dateOnly`         | A day but no time: the API flags `timeTBA` or `noSpecificTime`, or sends a day without an instant.    |
| `start.flags`            | The API's four flags, unmerged. An event flagged `dateTBD` can still carry a placeholder `localDate`. |
| `timezone`               | IANA zone of the event (on the event, not on `start`).                                                |

Announced shows without a date are real: a tour is often published before its dates are. They are
**included** by default, flagged `dateUndetermined`, and sorted **last**. Pass
`includeUndated: false` to leave them out.

`ticketmasterEventStartMs(event)` is the start as epoch milliseconds: the instant when the API has
a time, else the runtime-local midnight of the venue day, `NaN` for an undated event.
`compareTicketmasterEventsByStart` sorts ascending with undated events last. The day is built from
its parts on purpose: `new Date('2027-03-05')` is UTC midnight, which west of Greenwich is the
previous evening.

### Other fields

- `url`: the Ticketmaster event page. Always carried through; link to it for the purchase.
- `attractions`: the lineup (`TicketmasterEventAttraction`) in billing order as published. The API
  has no headliner/support role.
- `venue`: the first embedded venue (`TicketmasterEventVenue`). `nameDerivedFromUrl` is `true`
  when the name was recovered from the venue URL slug.
- `status`: a `TicketmasterEventStatus` (`onsale`, `offsale`, `canceled`, `postponed` or
  `rescheduled`); anything else arrives verbatim as `statusRaw`.
- `classification`: segment, genre and sub-genre (`TicketmasterClassification`).
- `priceRanges`: `TicketmasterPriceRange` entries (`type?`, `currency`, `min`, `max`).
- `images`: every image (`TicketmasterImage`) with `width`, `height`, `ratio`, `fallback` and,
  when the API supplies one, an `attribution` credit line. Use `pickTicketmasterImage`; never pick
  by array position (the first image is routinely a 2048 px asset).
- `packages` (`TicketmasterEventPackage`), `isPackageListing`: see the next section.

`pickTicketmasterImage(images, options?)` takes `TicketmasterPickImageOptions`: `minWidth`
(default 0), `maxWidth` (default unbounded), `ratio` (one or several, best first, in the API's
form `'16_9'`), `prefer` (`'largest'`, the default, or `'smallest'` within the band) and
`excludeFallback` (default `false`) and `outOfBand` (`'nearest'`, the default, or `'none'`). The
band is yours to set per slot: a list thumbnail might take `{ minWidth: 300, maxWidth: 800 }`, a
full-width header `{ minWidth: 1000 }`. An image without a usable `width` is never in a band.

When no image is inside the band, the rule is, in this order: the **smallest** image at or above
`minWidth` (too large is better than too small: it scales down cleanly); else the **widest** image
below it; else the **first** image, when none states a width. `ratio` and `prefer` do not apply
there; `excludeFallback` does. `outOfBand: 'none'` returns `undefined` instead, for a slot that
would rather show its own placeholder than an image of the wrong size. Any other `outOfBand`
throws `TypeError`.

## Upsell collapse

Ticketmaster publishes VIP packages, box seats, premium upgrades and add-ons such as parking as
**separate events** next to the standard one. Unfiltered, one concert appears three or four times.
By default every list answer folds these onto the standard event of the same show (same venue
day, same city, same artist) as `event.packages`:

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
`collapseTicketmasterUpsells`):

- An upsell is recognised by its name (`TICKETMASTER_UPSELL_PATTERN`: VIP, box seats, premium,
  platinum, package, comfort seats, lounge, suite, upgrade, hospitality, meet & greet, fast track,
  shuttle, parking, …).
- An upsell **without** a standard sibling survives, flagged `isPackageListing`: usually the
  standard sale sold out and was delisted, and this is the only listing left of a real show.
- Unless it is a pure add-on (`TICKETMASTER_ADDON_PATTERN`: vinyl room, shuttle, parking, "ticket not
  included"; tested on the event name and on the venue name, or the address line of a venue
  without a name): a sold-out show's parking listing would otherwise pose as a tour date.
  A real act whose name matches that pattern is dropped too when it stands alone;
  `dropOrphanAddOns: false` or a pattern of your own is the remedy.
- An upsell is never folded onto a different artist playing the same city that day, and an
  undated event is never grouped.
- `getEvent` cannot build `packages` on its own: the single-event endpoint knows nothing about
  sibling listings. The instance remembers the packages of every list answer it gave and attaches
  them to a later `getEvent` of the standard event, for at most 24 hours after their content was
  fetched (not with `cache: false`, where the instance remembers nothing).
- `searchEvents` collapses with the client's setting inside the one page it read; the list methods
  also take a per-call `collapseUpsells`.

`collapseUpsells: false` (client or call) returns the listings as the API publishes them.
`{ upsellPattern, addOnPattern, dropOrphanAddOns }` (`TicketmasterCollapseUpsellOptions`) replaces
the patterns. The setting is part of the cache key of what was computed with it. The detection is
pattern matching on names seen in the wild; a provider can change its naming at any time.

## Rate limits: quota vs throttle

A key has two budgets, and they fail differently:

|                       | Per-second throttle ("spike arrest")                                                              | Day quota                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Published figure      | 5 a second (getting-started text) or 2 (FAQ)                                                      | 5 000 calls a day by default                                                                                 |
| The library's default | 2 a second, 500 ms apart                                                                          | Reads the `Rate-Limit*` headers of every response                                                            |
| On a 429              | Every lane pauses 1 s; the request is sent up to 4 times in all, waiting 2 s, 4 s, 6 s in between | Nothing is re-sent: nothing succeeds before the reset, and each attempt would still be a call                |
| What you see          | Usually nothing; `RateLimitError` after the last send                                             | `TicketmasterQuotaError` with `resetAt`, on that call, on every queued one and on every later one until then |
| `onRateLimit` `kind`  | `'spike'`                                                                                         | `'quota'`                                                                                                    |

How a 429 is classified:

1. The gateway's fault code in the body decides: `…QuotaViolation` is the day quota,
   `…SpikeArrestViolation` the per-second throttle (matched by suffix).
2. A 429 **without** such a code is still the day quota when its headers say so:
   `Rate-Limit-Available` is 0 or less and `Rate-Limit-Reset` is a plausible reset (ahead of the
   clock and at most 25 hours out). Re-sending that request would only spend more of what is not
   there.
3. Anything else is `kind: 'unknown'` and treated like a throttle with a 1.5 s pause.

After a spent quota the instance refuses calls **without sending** until the reset
(`quotaBlockedUntil()`): until `Rate-Limit-Reset` when that is plausible by the same test, else for
`quotaBlockFallbackMs`. The block lives in that instance only, and `reset()` does not lift it. A
spent quota is a failure a stored copy may answer on a read without `refresh`; that is the main
purpose of the stale window.

`rateLimit` (`TicketmasterRateLimitConfig`):

| Option                 | Default                     | Meaning                                                                                 |
| ---------------------- | --------------------------- | --------------------------------------------------------------------------------------- |
| `maxPerSecond`         | `2`                         | Dispatches per sliding second. The conservative published figure. A positive integer.   |
| `minSpacingMs`         | `ceil(1000 / maxPerSecond)` | Minimum gap between two dispatches: a full window fired back to back is itself a burst. |
| `spikeCooldownMs`      | `1000`                      | Pause of every lane after a per-second 429.                                             |
| `unknownCooldownMs`    | `1500`                      | Pause after a 429 with no classifiable body.                                            |
| `quotaBlockFallbackMs` | 30 minutes                  | Quota block when a day-budget 429 carries no plausible reset.                           |

The core limiter adds its safety margin (`DEFAULT_RATE_MARGIN_MS`, 5 ms, see
[core](core.md#limiters)) to a positive gap and to the one-second window: with the defaults two
dispatches are 505 ms apart. The figures hold only when one instance uses the key.

`retry` (`Partial<TicketmasterRetryConfig>`; the two counts include the first send):

| Option                | Default | Meaning                                                                                                                                                    |
| --------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attempts`            | `2`     | Sends of one request that ends in a 5xx, a timeout or a network failure. A whole number of at least 1; `1` never re-sends. No other 4xx is ever re-sent.   |
| `baseDelayMs`         | `500`   | The wait before the first such re-send; it doubles per attempt, plus up to 500 ms of jitter.                                                               |
| `maxDelayMs`          | `10000` | The longest wait before any re-send, the ones after a 429 included (before jitter).                                                                        |
| `throttleAttempts`    | `4`     | Sends of one request answered with a per-second or unclassified 429. A whole number of at least 1; `1` never re-sends. A spent day quota is never re-sent. |
| `throttleBaseDelayMs` | `2000`  | The wait after such a 429 grows linearly: this figure times the number of sends so far, capped by `maxDelayMs`.                                            |

Watch the quota with `onQuota` or `getQuota()`. A `TicketmasterQuotaSnapshot` is
`{ limit, available, over?, resetAt, observedAt }` (`resetAt` in epoch ms, 0 when the header is
absent); a `TicketmasterRateLimitEvent` is `{ kind, errorCode, resetAt?, path, willRetry }`.

```ts
import { createTicketmasterClient, TicketmasterQuotaError } from 'music-api-toolkit/ticketmaster';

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
  if (error instanceof TicketmasterQuotaError) {
    console.warn('Day quota spent until', new Date(error.resetAt).toISOString());
  } else {
    throw error;
  }
}
```

The library assumes the counter is kept per key on the server, so that a reading covers every
process and device that uses the key. The terms say Ticketmaster may "rate limit or block
applications that make a large number of calls to the API that are not primarily in response to
direct user actions": keep `priority: 'low'` work small.

## Paging

The API refuses `size * page >= 1000`: nothing past item 1 000 can be read. The list methods read
pages (of 100 by default) until a short page, the reported total, `maxItems`, or that cap, and
report `truncated: true` when the read stopped before the last page. "The list ends here" and "the
read stopped here" are different facts. The library allows a page only when
`(page + 1) * size <= 1000`; any other page (a negative or fractional one too) is refused before
it is sent (`TicketmasterDeepPagingError`, on `searchEvents`, `searchAttractions`, `searchVenues`
and `getVenuesNear`), so that no call is spent on a request the API would answer with a 400.
`ticketmasterMaxPagesFor(size)` gives the number of readable pages: 10 at 100, 5 at 200. A `size`
outside 1 to 200 is clamped.

Narrow a query that hits the cap (a country, a date window, `upcomingOnly`) instead of paging
deeper.

## Caching

`ttl` (`Partial<TicketmasterTtlConfig>`; every field is a duration in milliseconds):

| Field                    | Default | Covers                                                                                               |
| ------------------------ | ------- | ---------------------------------------------------------------------------------------------------- |
| `eventsMs`               | 3 h     | Event lists (by attraction, location, venue), venue counts, a non-empty keyword-fallback result.     |
| `eventMs`                | 3 h     | A single event by id, its remembered "gone", and how long an indexed event answers `getEvent`.       |
| `searchMs`               | 3 h     | Keyword searches (events, attractions, venues); held in instance memory only.                        |
| `attractionCandidatesMs` | 7 d     | Attraction candidates behind `resolveAttraction`.                                                    |
| `attractionMissMs`       | 24 h    | An empty candidate list: an artist gains an attraction with a tour.                                  |
| `emptyArtistEventsMs`    | 6 h     | An empty keyword-fallback result.                                                                    |
| `venuesMs`               | 6 h     | Venue lists near a point, single venues, single attractions. At most 24 hours.                       |
| `maxStaleMs`             | 24 h    | How old a stored copy may be to answer a **failed** request. 24 hours is also the most; `0` = never. |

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

- **The 24-hour ceiling.** The terms allow caching Event Content only "for reasonable
  periods" and name no figure; 24 hours is this library's ceiling for that phrase, not a number
  from the terms, exported as `TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS`. `eventsMs`, `eventMs`,
  `searchMs`, `emptyArtistEventsMs`, `venuesMs` and `maxStaleMs` above it throw `ConfigError`, and nothing the
  client holds answers a read past it. The ceiling bounds what **answers a read**; it is not a
  deletion timer. An expired entry stays in a cache until that cache evicts it or you clear it.
- **Attractions and venues.** The terms do not define Event Content, so they do not say whether a
  venue or an attraction record is one. `venuesMs` (venue lists, single venues, single attractions)
  gets the ceiling: the conservative reading. `attractionCandidatesMs` and `attractionMissMs` have
  none: this library treats the candidate list behind `resolveAttraction` (an act's name, ids and
  classification) as not being Event Content. That is this library's reading; if you read the
  terms otherwise, set those two fields to 24 hours or less.
- `resolveAttraction` caches the **candidate list**, never the verdict, under the folded name
  ("Nova Lark" and "nova lark " share one entry). The matcher runs on every call with whatever
  identity you pass, so two same-name artists share one request and still get different answers.
  The keyword fallback is stored the same way: per name (and per `upcomingOnly`), before the genre
  rule, the scope cut and `maxItems`.
- **`refresh`.** A failed refresh rejects; no stored copy answers it, unless `staleOnError` is
  `'reads-and-refresh'`.
- **`staleOnError`** is the package-wide setting
  ([the `staleOnError` rule](core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy));
  this client's default is `'reads'`, `'never'` switches stale answers off, and
  `'reads-and-refresh'` extends everything below to a failed `refresh`, which a copy still inside
  its TTL may then answer too. The 24-hour ceiling, the 401/403 rule and the miss rule hold in
  every mode.
- **Stale answers** apply to reads without `refresh` by default: when the request fails, a stored copy up to
  `ttl.maxStaleMs` old (24 hours) answers instead, a spent day quota included. It never applies
  after a 401 or 403 (a rejected key) or to an invalid call argument (a `TypeError` or
  `RangeError` surfaces), and `0` disables it. The age is checked on every read the copy answers,
  not only on the one that failed.
- **`onStale` is how you tell.** The answer of such a read has the shape of a fresh one, and
  several methods return a bare resource, `null` or a tally with no room for a flag, so the one
  signal for the whole module is the `onStale` callback of the client. It is called before the
  read resolves, with `{ kind, error, ageMs }` (`TicketmasterStaleEvent`): `kind` (a
  `TicketmasterStaleKind`) names what the stored answer holds (`'events:list'`, `'events:page'`,
  `'event'`, `'venue-counts'`, `'venues:near'`, `'venue'`, `'attraction'`,
  `'attraction-candidates'`, `'artist-keyword-events'`), `error` is what the call would have
  rejected with, `ageMs` the copy's age. It is called once per failed request and once for every
  later read the same copy answers while the cache holds the failure; callers that joined one
  request share its one call, and a call that reads several stored answers (a list in chunks,
  `getEventsForArtist`) can report several. It is never called for a fresh cache hit, for a
  failure that surfaces, or (outside `'reads-and-refresh'`) for a read with `refresh`. With a cache of your own it depends on that
  cache asking `staleIfError` for every such read, as the
  [cache contract](core.md#the-cache-contract) requires.
- A copy answers a failed read without `refresh` only once it is past its TTL (inside it no
  request is sent) and no older than `maxStaleMs`. With the
  defaults the attraction candidates (7 days) are therefore never answered stale; lower
  `attractionCandidatesMs` below `maxStaleMs` if you want that.
- **A miss never answers a failure.** A stored "nothing there" is no evidence once the API cannot
  be asked: a remembered `null` (a gone event, attraction or venue), an empty event list, an empty
  `searchEvents` page, an empty candidate list, an empty keyword-fallback result, an empty
  `getVenuesNear` page and a `countEventsByVenue` tally that is zero for every venue all let the
  failure surface.
- **Keyword searches** (`searchEvents` and `listEvents` with a `keyword`, `searchAttractions`,
  `searchVenues`) live in a bounded memo of the instance (100 entries), never in the cache you
  passed, and are never served stale: typed search terms would only churn a persistent store.
- A `getEventsByAttraction` call with more than 50 ids is stored per request of 50 ids. A failed
  one is absent, never stored as empty, and is asked again by the next call; when at least one
  request succeeded the call throws `TicketmasterIncompleteResultError`, when all failed the last
  failure itself. Every other list is one stored entry: a failed page of `listEvents`,
  `getEventsNear` or `getEventsByVenue` and a failed group of `countEventsByVenue` reject with the
  failure itself, and nothing partial is stored or returned.
- Cache keys have the shape `ticketmaster:<scope>:v1:<parameters>`. What changes an answer is part
  of its key: the query (with `extra`), the rounded coordinates, `locale`, the `images` selection,
  the collapse setting (venue counts) and a non-default `baseUrl`. The API key never appears in a
  cache key.

### `cache: false` and `reset()`

With **`cache: false`** nothing is stored: no cache entry is written, and the client's own memory
(the search memo, the event index and the package memo) keeps nothing either. Concurrent identical
calls still share one request. It follows that no failed request is answered from a stored copy
(`onStale` is never called), every `getEvent` is a request, and a `getEvent` answer carries no
`packages`.

**`reset()`** removes all stored Ticketmaster content the client can reach:

- its own memory: the event index, the package memo and the search memo;
- the cache: **every** entry of the client's own default cache, and the entries whose key starts
  with `ticketmaster:` of a cache you injected. Other modules' entries in a shared cache stay;
  another Ticketmaster client on the same cache loses its copies too.

The limiter and a quota block are kept. Call it while no read is running: a request in flight
still delivers its answer and, with an injected cache, stores it. An injected cache must implement
`clear(prefixes)` as the [cache contract](core.md#the-cache-contract) describes for this to remove
anything from it.

The terms ask you to remove Event Content within 24 hours when its owner asks. `reset()` is this
library's part of that: it drops what the client and its cache hold. Copies you made elsewhere (a
database, a second cache, another process) are yours to remove.

### The event index

Events that arrive from the network in a list or page answer are indexed by id in the instance
(2 000 events at most), so a detail read after a list needs no request.

Its lifetime: an indexed event answers `getEvent` without a request for `ttl.eventMs` (3 hours by
default) from the moment the list that carried it arrived, the same lifetime as an event fetched
by id. After that it only ever answers a failed request, up to `ttl.maxStaleMs` (24 hours). It
lives in memory: it is gone with the process, with `reset()`, and for the oldest entries beyond
2 000; it is never written to the cache you passed. Lower `ttl.eventMs` if a detail view must not
show an event status up to three hours old; `getEvent(id, { refresh: true })` always asks.

The index is a store of Event Content like the cache and obeys the same rules:

- `getEvent` answers from it only while the entry is younger than `ttl.eventMs`; an event carries
  its status, and an older one is read again.
- `getEvent` with `refresh` never reads it first: the request is sent, and its failure surfaces
  (under `staleOnError: 'reads-and-refresh'` the indexed event may answer that failure).
- When the request of a plain `getEvent` fails and the cache has no copy that may answer, an
  indexed event may (not under `staleOnError: 'never'`): inside `ttl.maxStaleMs`, never after a 401 or 403. `onStale` reports it
  with kind `'event'`.
- Only answers from the network feed it. A list served from a stored copy says nothing new about
  its events, and an entry is replaced only by one fetched later.
- What is indexed is what the list returned: an event left out by `includeUndated: false` and an
  upsell listing folded into another event's `packages` are not indexed, and the events
  `countEventsByVenue` reads are not either. A `getEvent` answer from the network is.
- A 404 / 410 from the network removes the entry. `reset()` clears the index; with `cache: false`
  it holds nothing.

## Things the API does that you would not guess

- **`externalLinks.musicbrainz` is not a documented guarantee.** Many attractions have none. The
  identity match then falls back to the guarded name match.
- **`upcomingEventsTotal`** is treated by this library as a ranking hint, not a count of music
  events (it is understood to span every source system and every segment); `countEventsByVenue`
  gives the number an event query would return.
- **Relevance near a point** is understood to be proximity-tiered: a large radius mostly returns
  the centre.
- **The venue index holds dead and duplicate records** of one hall; `dedupeTicketmasterVenues`
  merges venues with the same name and city and keeps the record with the larger
  `upcomingEventsTotal`.
- **A single `locale`** loses venue names on events that cross ticketing systems; hence `'*'`.
- **The 429 classification** reads a gateway fault code from the body
  (`…SpikeArrestViolation`, `…QuotaViolation`). That is observed behaviour, not a documented
  contract; an unknown body degrades to the header test and then to the `unknown` throttle.

Each of these degrades to a safe default when the behaviour changes (no match, no collapse, an
unknown throttle), never to a wrong positive.

## Errors

`ConfigError`, `HttpError`, `RateLimitError`, `TimeoutError`, `NetworkError`, `ParseError` and
their base class `MusicApiError` are core classes: import them from `music-api-toolkit/core` (or
the package root). The three `Ticketmaster…Error` classes come from this module.

| Error                                        | When                                                                                                                                                                                                                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ConfigError`                                | An invalid configuration, when the factory runs (the list under [Configuration](#configuration)).                                                                                                                                                                                    |
| `TypeError`                                  | A bad call argument: an `extra` that names a reserved parameter or holds a non-string value, a `priority` other than `'high'`, `'normal'`, `'low'`.                                                                                                                                  |
| `RangeError`                                 | A bad call argument: a geo circle without finite numbers, a `maxItems` that is not a whole number of at least 1.                                                                                                                                                                     |
| `TicketmasterQuotaError`                     | The day quota is spent (extends `RateLimitError`; `resetAt`).                                                                                                                                                                                                                        |
| `RateLimitError`                             | A per-second or unclassified 429 that survived the re-sends.                                                                                                                                                                                                                         |
| `TicketmasterDeepPagingError`                | A page past the deep-paging cap, refused before sending (extends `MusicApiError`; `size`, `page`).                                                                                                                                                                                   |
| `TicketmasterIncompleteResultError`          | `getEventsByAttraction` with more than 50 ids, when some of its requests of 50 failed and at least one succeeded (extends `MusicApiError`; `partial`, `failed`, `total`; `cause` is the last failure). `partial` may be shown; never keep it as the list. No other method throws it. |
| `HttpError`                                  | Any other non-ok status: 401 for a bad key, 400 for a bad parameter, 5xx after the last send. `code` is the gateway's fault code when the body named one.                                                                                                                            |
| `TimeoutError`, `NetworkError`, `ParseError` | No answer in time, a failed connection, an ok answer that is not JSON or not a JSON object (never read as "gone" or as an empty list).                                                                                                                                               |

The three module errors take `(message, options)`; the option types are exported as
`TicketmasterQuotaErrorOptions` (`resetAt`, `url`, `code?`, `cause?`),
`TicketmasterDeepPagingErrorOptions` (`size`, `page`, `cause?`) and
`TicketmasterIncompleteResultErrorOptions` (`partial`, `failed`, `total`, `cause?`). Every error
of this module carries `provider: 'ticketmaster'`, and the messages the module writes itself start
with `ticketmaster: `.

Error URLs are redacted to origin and path, log lines and callback payloads carry the path only,
and a `NetworkError`'s `cause` is a redacted summary of what `fetch` threw, never that object. The
key is also removed by value from text the library does not write (a rejection message, the
gateway's error code): the API key does not reach a message, an error field or a log.

## Unverified against the live API

Taken from the Ticketmaster documentation and not checked against a live response:

- the single-resource paths `/attractions/{id}.json` and `/venues/{id}.json`;
- the `Rate-Limit-Over` header;
- the page size of 50 for the keyword fallback.

`near` is sent as `geoPoint=<latitude>,<longitude>`, the form with production evidence behind it.
The API reference describes `geoPoint` as a geohash; that form is not shipped.

Assumptions this module is built on, stated on this page without a documented guarantee and not
checked here:

- a request for a page past the deep-paging cap is answered with a 400 that still counts against
  the day quota (the reason such a page is refused before sending), and every re-send counts as a
  call;
- the rate-limit counter is kept per key;
- `upcomingEventsTotal` spans every source system and segment;
- relevance order near a point is proximity-tiered.

## Terms

What the [Ticketmaster API Terms of Use](https://developer.ticketmaster.com/support/terms-of-use/)
(last updated 2023-06-27) say, next to what this library does about it. This is a summary, not
legal advice; read the terms yourself. Every user of this library registers their own API key and
is bound by those terms.

- **Your own key.** The terms call the licence "non-sublicenseable, non-transferable", and do not
  allow selling or sublicensing access. The library ships no key; you pass your own.
- **Caching.** The terms say not to "Cache or store any Event Content other than for reasonable
  periods in order to provide the service you are providing." The library's defaults are hours,
  and it refuses an Event Content TTL or a stale window above 24 hours (its own ceiling, not a
  figure from the terms). A persistent cache you inject keeps what it is given until it evicts it.
- **Removal.** The terms ask for Event Content to be removed within 24 hours when its owner asks.
  `reset()` drops what the client and its cache hold.
- **No replacement.** The terms do not allow an application that "replicates or attempts to
  replace the unique essential user experience of Ticketmaster.com or the Ticketmaster apps". The
  library has no purchase flow and carries the event `url` through on every event.
- **Images.** The terms say the API is not to be used as "a generic image hosting service". The
  library passes image URLs through as the API sends them, with the `attribution` credit line when
  the API supplies one.
- **User-driven calls.** Ticketmaster may "rate limit or block applications that make a large
  number of calls to the API that are not primarily in response to direct user actions."
- **Privacy.** The terms require an application to disclose its data practices (a privacy
  policy). A location you pass as `near` reaches the provider; the library rounds it
  (`coordinateDecimals`).
- **Quota.** The default quota is 5 000 calls a day. The published per-second figures disagree (5
  in the documentation, 2 in the FAQ); the library defaults to 2.
- Ticketmaster is a trademark of its owner. This library is unofficial and not affiliated with,
  endorsed or sponsored by Ticketmaster or Live Nation.

## Exports

Everything `music-api-toolkit/ticketmaster` exports (the package root re-exports the same names).

### Factory

- `createTicketmasterClient`: `(config: TicketmasterClientConfig) => TicketmasterClient`; throws `ConfigError` for an invalid configuration.

### Client type

- `TicketmasterClient`: the object the factory returns; its methods are listed under [Methods](#methods).

### Config and option types

- `TicketmasterClientConfig`: the factory's options ([Configuration](#configuration)).
- `TicketmasterRateLimitConfig`: `rateLimit`: pacing and the pauses after a 429.
- `TicketmasterRetryConfig`: `retry`: how often and after which wait one request is sent again.
- `TicketmasterTtlConfig`: `ttl`: the lifetimes per kind of answer, and `maxStaleMs`.
- `TicketmasterGenreRules`: `genreRules`: the word lists of the same-name guard.
- `TicketmasterCollapseUpsellOptions`: `upsellPattern`, `addOnPattern`, `dropOrphanAddOns` for the upsell collapse.
- `TicketmasterImageSelection`: `'all'`, `'none'` or a list of `TicketmasterPickImageOptions`.
- `TicketmasterPickImageOptions`: width band (`minWidth`, `maxWidth`), `ratio`, `prefer`, `excludeFallback` and `outOfBand` of one image pick.
- `TicketmasterTransformOptions`: `{ images? }` for the `toTicketmaster…` transforms.
- `TicketmasterReadOptions`: `refresh`, `priority` and `retry`, accepted by every read.
- `TicketmasterRetryOverride`: a call's own `retry` bounds: `attempts`, `throttleAttempts`, `maxDelayMs`, each capped by the client's.
- `TicketmasterRequestPriority`: `'high' | 'normal' | 'low'`.
- `TicketmasterListOptions`: read options plus `maxItems`, `collapseUpsells`, `includeUndated`.
- `TicketmasterAttractionEventsOptions`: list options plus `near`, `countryCode`, `upcomingOnly` (`getEventsByAttraction`).
- `TicketmasterArtistEventsOptions`: those plus `keywordFallback` (`getEventsForArtist`).
- `TicketmasterNearEventsOptions`: list options plus `sort`, `upcomingOnly` (`getEventsNear`).
- `TicketmasterVenueEventsOptions`: list options plus `sort`, `upcomingOnly` (`getEventsByVenue`).
- `TicketmasterAttractionSearchOptions`: read options plus `size`, `page`, `segmentId` (`searchAttractions`).
- `TicketmasterVenueSearchOptions`: read options plus `size`, `page`, `countryCode`, `sort` (`searchVenues`, `getVenuesNear`).
- `TicketmasterEventQuery`: the query of `searchEvents` and `listEvents`.
- `TicketmasterEventSort`: the `sort` values of an events query (`'date,asc'`, `'relevance,desc'`, …).
- `TicketmasterGeoCircle`: `{ latitude, longitude, radius, unit? }`.
- `TicketmasterDistanceUnit`: `'km' | 'miles'`.
- `TicketmasterArtistRef`: the asking artist: `name`, `mbid?`, `genres?`, `attractionId?`, `ids?`.
- `TicketmasterGenreLabels`: what the genre helpers accept: a list of labels that may hold `null` or `undefined`, or `undefined`.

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
- `TicketmasterAttraction`: an attraction with its `mbids`, `externalLinks?` and `upcomingEventsTotal?`.
- `TicketmasterVenue`: a venue resource: the event venue's fields plus `id`, `images`, `upcomingEventsTotal?`.
- `TicketmasterPage`: `{ items, page }`: one page of a search.
- `TicketmasterPageInfo`: `size`, `number`, `totalElements`, `totalPages`.
- `TicketmasterEventList`: `{ events, total?, truncated }`: a drained list.
- `TicketmasterVenueEventCounts`: `{ counts, truncated }`: the answer of `countEventsByVenue`.
- `TicketmasterAttractionMatch`: `{ attraction, matchedBy }`: the answer of `resolveAttraction`.
- `TicketmasterArtistEvents`: `{ match, source, events, truncated }`: the answer of `getEventsForArtist`.
- `TicketmasterQuotaSnapshot`: one reading of the `Rate-Limit*` headers.
- `TicketmasterRateLimitEvent`: the payload of `onRateLimit`.
- `TicketmasterStaleEvent`: the payload of `onStale`: `kind`, `error`, `ageMs`.
- `TicketmasterStaleKind`: what a stored answer holds, named by the scope of its cache key.

### Raw types

The Discovery API's resources as the API is observed to send them; every field except the ids is
optional.

- `TicketmasterRawEvent`: an event record.
- `TicketmasterRawEventDates`: its `dates` object (start, end, timezone, status).
- `TicketmasterRawVenue`: a venue record.
- `TicketmasterRawAttraction`: an attraction record.
- `TicketmasterRawClassification`: one classification (segment, genre, sub-genre, type).
- `TicketmasterRawNamed`: `{ id?, name? }`, the shape of a classification part.
- `TicketmasterRawImage`: an image record.
- `TicketmasterRawExternalLink`: `{ id?, url? }`.
- `TicketmasterRawExternalLinks`: external links per kind (`musicbrainz`, `homepage`, …).
- `TicketmasterRawUpcomingEvents`: `upcomingEvents`: `_total` and a count per source system.
- `TicketmasterRawPromoter`: a promoter record.
- `TicketmasterRawPage`: the `page` object of a collection.
- `TicketmasterRawCollection`: a collection response: `_embedded`, `_links`, `page`.
- `TicketmasterRawFault`: the gateway's error body; on a 429 its `errorcode` names the budget.

### Helpers

- `matchTicketmasterAttraction`: `(candidates, artist, artistGenres, genreRules?)`: the resolve decision as a pure function.
- `isSameTicketmasterArtistName`: `(attractionName, artistName)`: equal after folding case and diacritics, a leading "the" ignored.
- `isTicketmasterTributeAct`: `(attractionName, artistName)`: the attraction name carries a tribute marker and the artist's does not.
- `isTicketmasterNamesakeEvent`: `(event, artistName, artistGenres, genreRules?)`: every lineup entry of that name conflicts with the artist's genres.
- `ticketmasterGenresConflict`: `(artistGenres, ticketmasterGenres, rules?)`: the same-name guard.
- `ticketmasterGenresOverlap`: `(a, b, rules?)`: both sides carry labels and share a token.
- `hasTicketmasterDiscriminativeGenre`: `(genres, rules?)`: at least one label contains a discriminative marker.
- `collapseTicketmasterUpsells`: `(events, options?)`: the upsell collapse as a pure function; returns a new array.
- `isTicketmasterUpsellName`: `(name, pattern?)`: whether an event name marks an upsell listing.
- `ticketmasterPackageLabel`: `(name, pattern?)`: the short label of a package listing ("VIP Packages").
- `pickTicketmasterImage`: `(images, options?)`: one image for a slot of a known width, or `undefined`.
- `ticketmasterEventStartMs`: `(event)`: the start as epoch ms; `NaN` for an undated event.
- `compareTicketmasterEventsByStart`: a comparator: ascending by start, undated events last.
- `ticketmasterDistanceKm`: `(lat1, lon1, lat2, lon2)`: great-circle distance in kilometres.
- `dedupeTicketmasterVenues`: `(venues)`: merges venue records with the same name and city.
- `ticketmasterMaxPagesFor`: `(size)`: readable pages under the deep-paging cap.
- `parseTicketmasterRateLimitHeaders`: `(headers, now)`: the `Rate-Limit*` headers as a `TicketmasterQuotaSnapshot`, or `null`.
- `toTicketmasterEvent`: `(raw, options?)`: a raw event in the neutral model; never throws on a malformed record.
- `toTicketmasterEvents`: `(raw[], options?)`: a page of raw events; also takes `includeUndated`.
- `toTicketmasterAttraction`: `(raw, options?)`: a raw attraction in the neutral model.
- `toTicketmasterVenue`: `(raw, options?)`: a raw venue in the neutral model.

### Constants

- `TICKETMASTER_MUSIC_SEGMENT_ID`: the Discovery API's "Music" segment id, the default `segmentId`.
- `TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS`: 24 hours: this library's ceiling for how old Event Content may be when it answers a read.
- `TICKETMASTER_MAX_COORDINATE_DECIMALS`: 6: the most `coordinateDecimals` may be.
- `TICKETMASTER_DEFAULT_GENRE_RULES`: the default `genreRules`: English genre names, a starting selection.
- `TICKETMASTER_UPSELL_PATTERN`: the default pattern that marks an upsell listing by name.
- `TICKETMASTER_ADDON_PATTERN`: the default pattern of listings that are never a standalone ticket.

### Errors

- `TicketmasterQuotaError`: the day quota is spent; extends `RateLimitError`, carries `resetAt`.
- `TicketmasterQuotaErrorOptions`: its constructor options.
- `TicketmasterDeepPagingError`: a page past the deep-paging cap, refused before sending; carries `size`, `page`.
- `TicketmasterDeepPagingErrorOptions`: its constructor options.
- `TicketmasterIncompleteResultError`: some requests of a `getEventsByAttraction` list failed; carries `partial`, `failed`, `total`.
- `TicketmasterIncompleteResultErrorOptions`: its constructor options.
