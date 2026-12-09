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

Once you have a match, keep `match.attraction.id` and pass it as `artist.attractionId` next time:
that skips the resolve (`result.match` is then `null`, the id is yours already). Keep matches; ask
again later for misses. `null` means "no trustworthy match now", and an artist gains an attraction
when a tour is announced.

## Artist matching

`resolveAttraction(artist)` searches attractions by the artist's name (one request, 50
candidates) and then decides, as a pure function (`matchAttraction`). An empty name resolves to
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

The conflict rule (`genresConflict`) is deliberately narrow. It rejects only when

- both sides carry genre labels (missing data is unknown, not a mismatch),
- the **artist** side holds at least one discriminative genre: hip-hop, rap, jazz, classical,
  opera, K-pop, J-pop, Latin, reggaeton, reggae, country, metal, electronic, dance, EDM, house or
  techno,
- and the two sides share no token after normalisation. Related families are grouped: rap /
  hip-hop / grime / drill; R&B / soul / funk; dance / electronic / EDM / house / techno / dubstep;
  Latin / reggaeton; folk / songwriter / singer; metal / hardcore.

An artist filed only under umbrella genres (pop, rock, alternative, indie, folk,
singer/songwriter) is never rejected: Ticketmaster files acts under them freely, and a rule that
let any non-overlap reject would remove a real artist's only attraction. Labels are expected in
English. The attraction side is its classification's genre and sub-genre.

Without `getArtistGenres` and without `artist.genres` the guard has no signal and never rejects.
When `getArtistGenres` rejects, `resolveAttraction` rejects too: a name-only pick made without
the guard is exactly the wrong answer a caller would keep. An empty answer degrades to name-only.

### The keyword fallback

When no attraction resolves, `getEventsForArtist` searches events by keyword (one request of 50,
`sort: 'date,asc'`) and keeps only what is safe:

- events with the artist's name in their **lineup** (the keyword search also matches titles,
  venues and descriptions);
- not a namesake's event: an event whose every lineup entry of that name conflicts with the
  artist's genres is dropped (`isNamesakeEvent`);
- inside your scope: the keyword search is worldwide, so `near` (when given, else `countryCode`)
  is applied to the results. An event without coordinates cannot prove it is in range and is
  dropped under `near`.

Only that one page is read. `result.truncated` is `true` when the page came back full or the API
reported more hits than the page holds: the search had more than was looked at. The result is
sorted with `compareEventsByStart`. When `getArtistGenres` rejects on this path only (the resolve
did not need it), the namesake rule runs without genres instead of failing the fallback.

Switch it off with `keywordFallback: false`.

## Configuration

`createTicketmasterClient(config)` takes a `TicketmasterClientConfig`:

| Option               | Default                                           | Meaning                                                                                                                                                                           |
| -------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`             | required                                          | Your own Discovery API key; the library ships none. Sent as the `apikey` query parameter and nowhere else.                                                                        |
| `fetch`              | platform `fetch`                                  | Any `FetchLike`.                                                                                                                                                                  |
| `cache`              | own in-memory cache                               | A `Cache`, or `false` to switch caching off (concurrent identical calls still share one request).                                                                                 |
| `logger`             | silent                                            | `{ debug, warn }`.                                                                                                                                                                |
| `baseUrl`            | `'https://app.ticketmaster.com/discovery/v2'`     | Trailing slashes are dropped. A non-default root is part of every cache key.                                                                                                      |
| `locale`             | `'*'`                                             | Discovery `locale`. With a single locale, venues of events that cross ticketing systems come back without a name.                                                                 |
| `segmentId`          | `TICKETMASTER_MUSIC_SEGMENT_ID`                   | Segment every events and attractions query is pinned to. `null` removes the pin (sports, theatre, film).                                                                          |
| `timeoutMs`          | `15000`                                           | Per request; a positive number.                                                                                                                                                   |
| `rateLimit`          | see [Rate limits](#rate-limits-quota-vs-throttle) | `TicketmasterRateLimitConfig`.                                                                                                                                                    |
| `transientRetries`   | `1`                                               | Re-sends after a 5xx, a timeout or a network failure (never after a 4xx). `0` disables. Each one spends a unit of the day quota.                                                  |
| `ttl`                | see [Caching](#caching)                           | `Partial<TicketmasterTtlConfig>`. The fields that hold Event Content are refused above 24 hours.                                                                                  |
| `staleIfErrorMs`     | 24 hours                                          | How old a stored copy may be to answer a failed request. 24 hours is also the most; `0` = never. Never applies after a 401 or 403, to a read with `refresh`, or to a stored miss. |
| `coordinateDecimals` | `2`                                               | Decimal places coordinates are rounded to, in the request and in the cache key (about 1.1 km). A whole number from 0 to 6 (`TICKETMASTER_MAX_COORDINATE_DECIMALS`).               |
| `collapseUpsells`    | `true`                                            | Fold upsell / VIP sibling listings into their standard event. `false`, or `TicketmasterCollapseUpsellOptions`.                                                                    |
| `images`             | `'all'`                                           | Which images a resource keeps: `'all'`, `'none'`, or a list of picks (`TicketmasterPickImageOptions`). Part of the cache key.                                                     |
| `getArtistGenres`    | none                                              | Genres of the asking artist, for the same-name guard.                                                                                                                             |
| `onQuota`            | none                                              | Called for every response that carries a usable rate-limit reading.                                                                                                               |
| `onRateLimit`        | none                                              | Called for every 429, after classification, before any retry or throw.                                                                                                            |
| `onStale`            | none                                              | Called every time a read is answered from a stored copy because its request failed, with a `TicketmasterStaleEvent`. See [Caching](#caching).                                     |

An invalid configuration throws `ConfigError` when the factory runs: no `apiKey`, a negative or
non-finite duration, a `timeoutMs` that is not positive, a `rateLimit.maxPerSecond` that is not a
positive integer, a `transientRetries` or `rateLimit.maxThrottleRetries` that is not a whole
number, a `coordinateDecimals` that is not a whole number from 0 to 6, and `ttl.eventsMs`,
`ttl.eventMs`, `ttl.searchMs`, `ttl.emptyArtistEventsMs` or `staleIfErrorMs` above 24 hours. A
callback of yours (`onQuota`, `onRateLimit`, `onStale`) that throws is logged and never fails a
request.

Create one client per key and process: every instance has its own limiter, quota state and session
memory, and several instances together overrun the key's per-second budget.

Options every call accepts (`TicketmasterCallOptions`):

| Option     | Default    | Meaning                                                                                                                                                   |
| ---------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refresh`  | `false`    | Go to the network. The stored copy is replaced only on success; a failure surfaces, on every method.                                                      |
| `priority` | `'normal'` | `TicketmasterRequestPriority`: `'high'`, `'normal'` or `'low'`; any other value rejects with `TypeError` when the request is about to be sent. See below. |

A waiting request is served before every waiting request of a lower lane, in arrival order within
one: `'high'` for what a person is looking at, `'low'` for work nobody is waiting on. The lanes
share the one per-second budget.

`refresh` follows the rule every module of this library shares: a failed refresh rejects with the
failure and is never answered from a stored copy, `getEvent` and its event index included. Only a
read **without** `refresh` may be answered from a stored copy when its request fails, under the
rules in [Caching](#caching). A refresh that arrives while a plain read of the same key is in
flight shares that request, not a stored answer that stood in for its failure.

## Methods

| Method                                   | Returns                                    | Notes                                                                                                               |
| ---------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `searchEvents(query, options?)`          | `TicketmasterPage<TicketmasterEvent>`      | One page of `/events` (`query.page`), in the API's order, with the client's upsell collapse.                        |
| `listEvents(query, options?)`            | `TicketmasterEventList`                    | Reads pages until a short one, `maxItems`, or the deep-paging cap.                                                  |
| `getEventsByAttraction(ids, options?)`   | `TicketmasterEventList`                    | Upcoming events of one or many attractions; ids are folded into requests of 50. Sorted with `compareEventsByStart`. |
| `getEventsNear(center, options?)`        | `TicketmasterEventList`                    | Default: one request of 100 (`maxItems: 100`), `sort: 'relevance,desc'`, `upcomingOnly: false`.                     |
| `getEventsByVenue(venueId, options?)`    | `TicketmasterEventList`                    | Default `sort: 'date,asc'`, `upcomingOnly: false`.                                                                  |
| `getEvent(id, options?)`                 | `TicketmasterEvent \| null`                | `null` means gone (404 / 410) and nothing else. See [The event index](#the-event-index).                            |
| `countEventsByVenue(venueIds, options?)` | `Record<string, number>`                   | Upcoming-event tallies per venue, counted from `/events` with the upsell collapse.                                  |
| `searchAttractions(keyword, options?)`   | `TicketmasterPage<TicketmasterAttraction>` | `size` defaults to 20; `page`, `segmentId`.                                                                         |
| `getAttraction(id, options?)`            | `TicketmasterAttraction \| null`           | `null` for 404 / 410.                                                                                               |
| `searchVenues(keyword, options?)`        | `TicketmasterPage<TicketmasterVenue>`      | `size` defaults to 20. `countryCode` biases the ranking toward one market.                                          |
| `getVenuesNear(center, options?)`        | `TicketmasterPage<TicketmasterVenue>`      | Default `sort: 'relevance,desc'`.                                                                                   |
| `getVenue(id, options?)`                 | `TicketmasterVenue \| null`                | `null` for 404 / 410.                                                                                               |
| `resolveAttraction(artist, options?)`    | `TicketmasterAttractionMatch \| null`      | See [Artist matching](#artist-matching).                                                                            |
| `getEventsForArtist(artist, options?)`   | `TicketmasterArtistEvents`                 | Resolve, then events; else the keyword fallback. `refresh` re-reads the events, not the attraction candidates.      |
| `getQuota()`                             | `TicketmasterQuotaSnapshot \| null`        | The last reading of the rate-limit headers in this instance.                                                        |
| `quotaBlockedUntil()`                    | `number`                                   | Epoch ms until which the instance refuses calls after a spent day quota, else 0.                                    |
| `reset()`                                | `void`                                     | Drops the instance's session state (event index, package memo, search memo). The injected cache is yours to clear.  |

List options (`TicketmasterListOptions`, on every method that returns a `TicketmasterEventList`):

| Option            | Default                      | Meaning                                                                                                             |
| ----------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `maxItems`        | drain to the deep-paging cap | Stop after this many items, rounded up to whole pages. On `getEventsByAttraction` it applies per request of 50 ids. |
| `collapseUpsells` | the client's                 | Per-call override.                                                                                                  |
| `includeUndated`  | `true`                       | Keep events that have no date yet (they come last).                                                                 |

`getEventsByAttraction` and `getEventsForArtist` add `near`, `countryCode` and `upcomingOnly`
(default `true`); `getEventsForArtist` adds `keywordFallback` (default `true`). `getEventsNear` and
`getEventsByVenue` add `sort` and `upcomingOnly` (default `false`).

`getEventsForArtist` with `refresh` re-reads the events only: which attraction an artist is does
not change with a pull, and re-reading the candidates would cost one more request per artist. Call
`resolveAttraction(artist, { refresh: true })` for those.

`TicketmasterEventQuery` (for `searchEvents` and `listEvents`): `keyword`, `attractionId`,
`venueId` (one id or a list), `near`, `countryCode`, `startDateTime`, `endDateTime` (a `Date` or
epoch ms), `upcomingOnly` (shorthand for `startDateTime` = now; ignored when `startDateTime` is
given), `sort`, `size` (1 to 200, default 100), `page` (read by `searchEvents` only), `segmentId`,
and `extra`.

`extra` carries documented parameters the type does not model (`classificationName`, `dmaId`, …)
and is part of the cache key. The names the client writes itself are **reserved**, in any casing:
`apikey`, `size`, `page`, `locale`, `segmentId`, `sort`, `keyword`, `attractionId`, `venueId`,
`geoPoint`, `latlong`, `radius`, `unit`, `countryCode`, `startDateTime` and `endDateTime`. An
`extra` that names one, has an empty name or a value that is not a string, throws `TypeError`:
through `extra`, `size` and `page` would pass the deep-paging check unseen and `apikey` would
replace the key. Use the typed field instead.

Bad call arguments are plain errors, not `ConfigError`: a call rejects with `TypeError` for a
reserved `extra` name and with `RangeError` for a geo circle (`near`, `center`) whose latitude,
longitude or radius is not a finite number. The radius is rounded to a whole number of at least 1.

**Order.** Every list answer puts undated events last. A list read with `sort: 'date,asc'`
(`getEventsByVenue` by default, `listEvents` when you ask for it), every `getEventsByAttraction`
answer and the keyword fallback are sorted with `compareEventsByStart`: the server's date order
places a date-only event by its own reading of the day. Any other sort keeps the server's order
among the dated events. `searchEvents` returns the page as the API ordered it.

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
```

## The event model

Results are a neutral, JSON-serialisable model (`TicketmasterEvent`), not the raw API shape. The
raw types (`TicketmasterRawEvent`, …) and the transforms (`toTicketmasterEvent`, …) are exported
for callers that hold raw payloads.

### Dates, and undated events

| Field                    | Meaning                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `start.dateTime`         | UTC instant. Present only when the API has a start time.                                              |
| `start.localDate`        | The **venue's** calendar day, `YYYY-MM-DD`. Every calendar-day decision reads this first.             |
| `start.localTime`        | Venue-local wall time, `HH:mm:ss`.                                                                    |
| `start.dateUndetermined` | No day yet: the API flags `dateTBA` or `dateTBD`, or sends neither `dateTime` nor `localDate`.        |
| `start.dateOnly`         | A day but no time.                                                                                    |
| `start.flags`            | The API's four flags, unmerged. An event flagged `dateTBD` can still carry a placeholder `localDate`. |
| `timezone`               | IANA zone of the event.                                                                               |

Announced shows without a date are real: a tour is often published before its dates are. They are
**included** by default, flagged `dateUndetermined`, and sorted **last**. Pass
`includeUndated: false` to leave them out.

`eventStartMs(event)` is the start as epoch milliseconds: the instant when the API has a time,
else the runtime-local midnight of the venue day, `NaN` for an undated event.
`compareEventsByStart` sorts ascending with undated events last. The day is built from its parts
on purpose: `new Date('2027-03-05')` is UTC midnight, which west of Greenwich is the previous
evening.

### Other fields

- `url`: the Ticketmaster event page. Always carried through; link to it for the purchase.
- `attractions`: the lineup in billing order as published. The API has no headliner/support role.
- `venue`: the first embedded venue. `nameDerivedFromUrl` is `true` when the name was recovered
  from the venue URL slug.
- `status`: `onsale`, `offsale`, `canceled`, `postponed` or `rescheduled`; anything else arrives
  verbatim as `statusRaw`.
- `images`: every image with `width`, `height`, `ratio`, `fallback` and, when the API supplies
  one, an `attribution` credit line to show with the image. Use `pickTicketmasterImage`; never
  pick by array position (the first image is routinely a 2048 px asset).
- `packages`, `isPackageListing`: see the next section.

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

The rules (`collapseUpsells`, also exported as a pure function):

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
  them to a later `getEvent` of the standard event, for 24 hours at most.
- `searchEvents` collapses with the client's setting inside the one page it read; the list methods
  also take a per-call `collapseUpsells`.

`collapseUpsells: false` (client or call) returns the listings as the API publishes them.
`{ upsellPattern, addOnPattern, dropOrphanAddOns }` replaces the patterns. The setting is part of
the cache key of what was computed with it. The detection is
pattern matching on names seen in the wild; a provider can change its naming at any time.

## Rate limits: quota vs throttle

A key has two budgets, and they fail differently:

|                       | Per-second throttle ("spike arrest")                                               | Day quota                                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Published figure      | 5 a second (getting-started text) or 2 (FAQ)                                       | 5 000 calls a day by default                                                                                 |
| The library's default | 2 a second, 500 ms apart                                                           | Reads the `Rate-Limit*` headers of every response                                                            |
| On a 429              | Every lane pauses 1 s; the request is re-sent up to 3 times, waiting 2 s, 4 s, 6 s | Nothing is re-sent: nothing succeeds before the reset, and each attempt would still count                    |
| What you see          | Usually nothing; `RateLimitError` after the last re-send                           | `TicketmasterQuotaError` with `resetAt`, on that call, on every queued one and on every later one until then |
| `onRateLimit` `kind`  | `'spike'`                                                                          | `'quota'`                                                                                                    |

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
`quotaBlockFallbackMs`. The block lives in that instance only. A spent quota is a failure a stored
copy may answer on a read without `refresh`; that is the main purpose of the stale window.

`rateLimit` (`TicketmasterRateLimitConfig`):

| Option                 | Default                     | Meaning                                                                                 |
| ---------------------- | --------------------------- | --------------------------------------------------------------------------------------- |
| `maxPerSecond`         | `2`                         | Dispatches per sliding second. The conservative published figure.                       |
| `minSpacingMs`         | `ceil(1000 / maxPerSecond)` | Minimum gap between two dispatches: a full window fired back to back is itself a burst. |
| `spikeCooldownMs`      | `1000`                      | Pause of every lane after a per-second 429.                                             |
| `unknownCooldownMs`    | `1500`                      | Pause after a 429 with no classifiable body.                                            |
| `maxThrottleRetries`   | `3`                         | Re-sends of one request after a non-quota 429.                                          |
| `throttleRetryBaseMs`  | `2000`                      | Base of the linear wait between those re-sends (base × attempt).                        |
| `quotaBlockFallbackMs` | 30 minutes                  | Quota block when a day-budget 429 carries no plausible reset.                           |

Watch the quota with `onQuota` or `getQuota()`:

```ts
import { createTicketmasterClient, TicketmasterQuotaError } from 'music-api-toolkit/ticketmaster';

const ticketmaster = createTicketmasterClient({
  apiKey: 'YOUR_TICKETMASTER_API_KEY',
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

The counter is kept per key on the server, so a reading covers every process and device that uses
the key. The terms allow Ticketmaster to rate limit or block applications whose calls are not
primarily in response to direct user actions: keep `priority: 'low'` work small.

## Paging

The API refuses `size * page >= 1000`: nothing past item 1 000 can be read. The list methods read
100 per page until a short page, the reported total, `maxItems`, or that cap, and report
`truncated: true` when the read stopped before the last page. "The list ends here" and "the read
stopped here" are different facts. The library allows a page only when
`(page + 1) * size <= 1000`; any other page (a negative or fractional one too) is refused before
it is sent (`TicketmasterDeepPagingError`), because the API answers it with a 400 that still costs
a unit of the quota. `maxPagesFor(size)` gives the number of readable pages: 10 at 100, 5 at 200.
A `size` outside 1 to 200 is clamped.

Narrow a query that hits the cap (a country, a date window, `upcomingOnly`) instead of paging
deeper.

## Caching

`ttl` (`Partial<TicketmasterTtlConfig>`; every field is a duration in milliseconds):

| Field                    | Default | Covers                                                                                           |
| ------------------------ | ------- | ------------------------------------------------------------------------------------------------ |
| `eventsMs`               | 3 h     | Event lists (by attraction, location, venue), venue counts, a non-empty keyword-fallback result. |
| `eventMs`                | 3 h     | A single event by id, its remembered "gone", and how long an indexed event answers `getEvent`.   |
| `searchMs`               | 3 h     | Keyword searches (events, attractions, venues); held in instance memory only.                    |
| `attractionCandidatesMs` | 7 d     | Attraction candidates behind `resolveAttraction` (attractions are not Event Content).            |
| `attractionMissMs`       | 24 h    | An empty candidate list: an artist gains an attraction with a tour.                              |
| `emptyArtistEventsMs`    | 6 h     | An empty keyword-fallback result.                                                                |
| `venuesMs`               | 6 h     | Venue lists near a point, single venues, single attractions.                                     |

```ts
import { createTicketmasterClient } from 'music-api-toolkit/ticketmaster';

const ticketmaster = createTicketmasterClient({
  apiKey: 'YOUR_TICKETMASTER_API_KEY',
  ttl: { eventsMs: 60 * 60 * 1000, eventMs: 30 * 60 * 1000, attractionMissMs: 6 * 60 * 60 * 1000 },
  staleIfErrorMs: 12 * 60 * 60 * 1000,
});

// A pull-to-refresh: the network, or the failure. Never a stored copy.
const fresh = await ticketmaster.getEventsByVenue('YOUR_VENUE_ID', { refresh: true, priority: 'high' });
console.log(fresh.events.length);
```

- **The 24-hour ceiling is enforced.** The terms allow caching Event Content only "for reasonable
  periods" and name no figure; 24 hours is this library's ceiling for that phrase, exported as
  `TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS`. `eventsMs`, `eventMs`, `searchMs`,
  `emptyArtistEventsMs` and `staleIfErrorMs` above it throw `ConfigError`. `attractionCandidatesMs`, `attractionMissMs` and `venuesMs` have no
  ceiling.
- `resolveAttraction` caches the **candidate list**, never the verdict, under the folded name
  ("Nova Lark" and "nova lark " share one entry). The matcher runs on every call with whatever
  identity you pass, so two same-name artists share one request and still get different answers.
  The keyword fallback is stored the same way: per name, before the genre rule and the scope cut.
- **`refresh`.** A failed refresh rejects; no stored copy answers it.
- **Stale-if-error** applies to reads without `refresh`: when the request fails, a stored copy up
  to `staleIfErrorMs` old (24 hours) answers instead, a spent day quota included. It never applies
  after a 401 or 403 (a rejected key) or to an invalid call argument (a `TypeError` or
  `RangeError` surfaces), and `0` disables it. The age is checked on every read the copy answers,
  not only on the one that failed.
- **`onStale` is how you tell.** The answer of such a read has the shape of a fresh one, and
  several methods return a bare resource, `null` or a tally with no room for a flag, so the one
  signal for the whole module is the `onStale` callback of the client. It is called before the
  read resolves, with `{ kind, error, ageMs }` (`TicketmasterStaleEvent`): `kind` names what the
  stored answer holds (`'events:list'`, `'events:page'`, `'event'`, `'venue-counts'`,
  `'venues:near'`, `'venue'`, `'attraction'`, `'attraction-candidates'`,
  `'artist-keyword-events'`), `error` is what the call would have rejected with, `ageMs` the
  copy's age. It is called once per failed request and once for every later read the same copy
  answers while the cache holds the failure; callers that joined one request share its one call,
  and a call that reads several stored answers (a list in chunks, `getEventsForArtist`) can
  report several. It is never called for a fresh cache hit, for a `refresh`, or for a failure
  that surfaces. With a cache of your own it depends on that cache asking `staleIfError` for
  every such read, as the [cache contract](core.md#the-cache-contract) requires.
- **A miss never answers a failure.** A stored "nothing there" is no evidence once the API cannot
  be asked: a remembered `null` (a gone event, attraction or venue), an empty event list, an empty
  `searchEvents` page, an empty candidate list, an empty keyword-fallback result, an empty
  `getVenuesNear` page and a `countEventsByVenue` tally that is zero for every venue all let the
  failure surface.
- **Keyword searches** (`searchEvents` and `listEvents` with a `keyword`, `searchAttractions`,
  `searchVenues`) live in a bounded memo of the instance, never in the cache you passed, and are
  never served stale: typed search terms would only churn a persistent store.
- A list that needed several requests is stored per request. A failed one is absent, never stored
  as empty, and is asked again by the next call; the call itself throws
  `TicketmasterIncompleteResultError`.
- What changes an answer is part of its cache key: the query (with `extra`), the rounded
  coordinates, `locale`, the `images` selection, the collapse setting (venue counts) and a
  non-default `baseUrl`. The API key never appears in a cache key.
- If Ticketmaster asks you to remove Event Content, `cache.clear(['ticketmaster:'])` on the cache
  you passed plus `reset()` on the client drops everything this module holds.

### The event index

Every event that arrives from the network in a list or page answer is indexed by id in the
instance (2 000 events at most), so a detail read after a list needs no request. The index is a
store of Event Content like the cache and obeys the same rules:

- `getEvent` answers from it only while the entry is younger than `ttl.eventMs`; an event carries
  its status, and an older one is read again.
- `getEvent` with `refresh` never reads it: the request is sent, and its failure surfaces.
- When the request of a plain `getEvent` fails and the cache has no copy that may answer, an
  indexed event may: inside `staleIfErrorMs`, never after a 401 or 403. `onStale` reports it
  with kind `'event'`.
- Only answers from the network feed it. A list served from a stored copy says nothing new about
  its events, and an entry is replaced only by one fetched later.
- A 404 / 410 from the network removes the entry. `reset()` clears the index.

## Things the API does that you would not guess

- **`externalLinks.musicbrainz` is not a documented guarantee.** Many attractions have none. The
  identity match then falls back to the guarded name match.
- **`upcomingEventsTotal`** counts every source system and every segment. It is a ranking hint,
  not a count of music events; `countEventsByVenue` gives the number an event query would return.
- **Relevance near a point is proximity-tiered**: a large radius mostly returns the centre.
- **The venue index holds dead and duplicate records** of one hall; `dedupeVenues` merges venues
  with the same name and city.
- **A single `locale`** loses venue names on events that cross ticketing systems; hence `'*'`.
- **The 429 classification** reads a gateway fault code from the body
  (`…SpikeArrestViolation`, `…QuotaViolation`). That is observed behaviour, not a documented
  contract; an unknown body degrades to the header test and then to the `unknown` throttle.

Each of these degrades to a safe default when the behaviour changes (no match, no collapse, an
unknown throttle), never to a wrong positive.

## Other exports

| Export                                                                                           | Does                                                          |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `matchAttraction`, `isSameArtistName`, `isTributeAct`, `isNamesakeEvent`                         | The matching rules as pure functions.                         |
| `genresConflict`, `genresOverlap`, `hasDiscriminativeGenre`                                      | The genre rules.                                              |
| `collapseUpsells`, `isUpsellName`, `packageLabel`                                                | The upsell rules.                                             |
| `pickTicketmasterImage(images, options?)`                                                        | One image for a slot of a known width.                        |
| `eventStartMs`, `compareEventsByStart`                                                           | Start instant and ordering.                                   |
| `distanceKm(lat1, lon1, lat2, lon2)`                                                             | Great-circle distance in kilometres.                          |
| `dedupeVenues(venues)`                                                                           | Merges duplicate venue records.                               |
| `maxPagesFor(size)`                                                                              | Readable pages under the deep-paging cap.                     |
| `parseTicketmasterRateLimitHeaders(headers, now)`                                                | The `Rate-Limit*` headers as a `TicketmasterQuotaSnapshot`.   |
| `toTicketmasterEvent`, `toTicketmasterEvents`, `toTicketmasterAttraction`, `toTicketmasterVenue` | Raw payload → neutral model (`TicketmasterTransformOptions`). |
| `TICKETMASTER_MUSIC_SEGMENT_ID`                                                                  | The Discovery API's "Music" segment id.                       |
| `TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS`                                                          | 24 hours: this library's ceiling for keeping Event Content.   |
| `TICKETMASTER_MAX_COORDINATE_DECIMALS`                                                           | 6: the most `coordinateDecimals` may be.                      |
| `TICKETMASTER_UPSELL_PATTERN`, `TICKETMASTER_ADDON_PATTERN`                                      | The default upsell and add-on patterns.                       |

## Errors

| Error                                        | When                                                                                                                                                                                                                             |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                | An invalid configuration, when the factory runs: no `apiKey`, an invalid option, an Event Content TTL above 24 hours, a `coordinateDecimals` outside 0 to 6.                                                                     |
| `TypeError`                                  | A bad call argument: an `extra` that names a reserved parameter or holds a non-string value, a `priority` other than `'high'`, `'normal'`, `'low'`.                                                                              |
| `RangeError`                                 | A bad call argument: a geo circle without finite numbers.                                                                                                                                                                        |
| `TicketmasterQuotaError`                     | The day quota is spent (extends `RateLimitError`; `resetAt`).                                                                                                                                                                    |
| `RateLimitError`                             | A per-second or unclassified 429 that survived the re-sends.                                                                                                                                                                     |
| `TicketmasterDeepPagingError`                | A page past the deep-paging cap, refused before sending (`size`, `page`).                                                                                                                                                        |
| `TicketmasterIncompleteResultError`          | A list that needed several requests, some of which failed (`partial`, `failed`, `total`; `cause` is the last failure). `partial` may be shown; never keep it as the list. When every request failed, the cause itself is thrown. |
| `HttpError`                                  | Any other non-ok status: 401 for a bad key, 400 for a bad parameter, 5xx after the re-send. `code` is the gateway's fault code when the body named one.                                                                          |
| `TimeoutError`, `NetworkError`, `ParseError` | No answer in time, a failed connection, an ok answer that is not JSON.                                                                                                                                                           |

The three module errors take `(message, options)`; the option types are exported as
`TicketmasterQuotaErrorOptions` (`resetAt`, `url`, `code?`, `cause?`),
`TicketmasterDeepPagingErrorOptions` (`size`, `page`, `cause?`) and
`TicketmasterIncompleteResultErrorOptions` (`partial`, `failed`, `total`, `cause?`).

Error URLs are redacted to origin and path, log lines and callback payloads carry the path only,
and a `NetworkError`'s `cause` is a redacted summary of what `fetch` threw, never that object: the
API key does not reach a message, an error field or a log.

## Unverified against the live API

Taken from the Ticketmaster documentation and not checked against a live response:

- the single-resource paths `/attractions/{id}.json` and `/venues/{id}.json`;
- the `Rate-Limit-Over` header;
- the page size of 50 for the keyword fallback.

`near` is sent as `geoPoint=<latitude>,<longitude>`, the form with production evidence behind it.
The API reference describes `geoPoint` as a geohash; that form is not shipped.

## Terms

A summary of the [Ticketmaster API Terms of Use](https://developer.ticketmaster.com/support/terms-of-use/)
(last updated 2023-06-27), not legal advice; read them yourself.

- **Your own key.** The licence is "non-sublicenseable, non-transferable": do not ship one key
  for others to use, and do not sell or sublicense access.
- **Caching.** Do not "Cache or store any Event Content other than for reasonable periods in
  order to provide the service you are providing." The defaults here are hours, and the library
  refuses an Event Content TTL or a stale window above 24 hours. A persistent cache you inject
  keeps what it is given: bound it the same way.
- **Removal.** Be able to remove Event Content within 24 hours when its owner asks.
- **No replacement.** No application that "replicates or attempts to replace the unique essential
  user experience of Ticketmaster.com or the Ticketmaster apps". Keep and show the event `url`
  and link out for the purchase.
- **Images** are for presenting the event; the API is not "a generic image hosting service". Show
  `attribution` when an image has one.
- **User-driven calls.** Ticketmaster may "rate limit or block applications that make a large
  number of calls to the API that are not primarily in response to direct user actions."
- **Privacy.** Disclose your data practices to your users. A location you pass as `near` reaches
  the provider; the library rounds it (`coordinateDecimals`).
- **Quota.** 5 000 calls a day by default, per key. The published per-second figures disagree (5
  and 2); the library defaults to 2.
- Ticketmaster is a trademark of its owner. This library is not affiliated with, endorsed or
  sponsored by Ticketmaster or Live Nation.
