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
that skips the resolve. Keep matches; ask again later for misses. `null` means "no trustworthy
match now", and an artist gains an attraction when a tour is announced.

## Artist matching

`resolveAttraction(artist)` searches attractions by the artist's name (one request, 50
candidates) and then decides, as a pure function (`matchAttraction`):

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
- it **provably is another artist**: it carries MusicBrainz ids and none is the artist's;
- its genres **conflict** with the artist's (the same-name guard).

### The same-name guard and the injected genre resolver

Many attractions carry no MusicBrainz id. For those, the only signal that separates two acts with
one name is genre: a jazz pianist is not the metal band of the same name. The library does not
know your artist's genres, so you inject them:

- `artist.genres`, when you already hold them, or
- `getArtistGenres(artist)` in the client configuration, called only when the name tiers are
  needed (never for an identity match).

`TicketmasterArtistRef`:

| Field          | Meaning                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `name`         | Required.                                                                                      |
| `mbid`         | MusicBrainz artist id. Enables the identity match.                                             |
| `genres`       | Genres of this artist when you already have them; skips `getArtistGenres`.                     |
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

Umbrella genres (pop, rock, alternative, indie, folk) never reject: Ticketmaster files acts under
them freely, and a rule that let any non-overlap reject would remove a real artist's only
attraction. Labels are expected in English.

Without `getArtistGenres` and without `artist.genres` the guard has no signal and never rejects.
When `getArtistGenres` rejects, `resolveAttraction` rejects too: a name-only pick made without
the guard is exactly the wrong answer a caller would keep. An empty answer degrades to name-only.

### The keyword fallback

When no attraction resolves, `getEventsForArtist` searches events by keyword (one request of 50,
sorted by date) and keeps only what is safe:

- events with the artist's name in their **lineup** (the keyword search also matches titles,
  venues and descriptions);
- not a namesake's event: an event whose every lineup entry of that name conflicts with the
  artist's genres is dropped (`isNamesakeEvent`);
- inside your scope: the keyword search is worldwide, so `near` and `countryCode` are applied to
  the results. An event without coordinates cannot prove it is in range and is dropped under
  `near`.

Switch it off with `keywordFallback: false`.

## Configuration

`createTicketmasterClient(config)`:

| Option               | Default                                           | Meaning                                                                                                           |
| -------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `apiKey`             | required                                          | Your own Discovery API key. `ConfigError` without one. Sent as the `apikey` query parameter and nowhere else.     |
| `fetch`              | platform `fetch`                                  | Any `FetchLike`.                                                                                                  |
| `cache`              | own in-memory cache                               | A `Cache`, or `false` to switch caching off (concurrent identical calls still share one request).                 |
| `logger`             | silent                                            | `{ debug, warn }`.                                                                                                |
| `baseUrl`            | `'https://app.ticketmaster.com/discovery/v2'`     |                                                                                                                   |
| `locale`             | `'*'`                                             | Discovery `locale`. With a single locale, venues of events that cross ticketing systems come back without a name. |
| `segmentId`          | `TICKETMASTER_MUSIC_SEGMENT_ID`                   | Segment every events and attractions query is pinned to. `null` removes the pin (sports, theatre, film).          |
| `timeoutMs`          | `15000`                                           | Per request.                                                                                                      |
| `rateLimit`          | see [Rate limits](#rate-limits-quota-vs-throttle) | `TicketmasterRateLimitConfig`.                                                                                    |
| `transientRetries`   | `1`                                               | Re-sends after a 5xx, a timeout or a network failure. `0` disables. Each one spends a unit of the day quota.      |
| `ttl`                | see [Caching](#caching)                           | `TicketmasterTtlConfig`.                                                                                          |
| `staleIfErrorMs`     | 24 hours                                          | How old a stored copy may be to answer a failed request. `0` = never. Never applies after a 401 or 403.           |
| `coordinateDecimals` | `2`                                               | Decimal places coordinates are rounded to, in the request and in the cache key (about 1.1 km).                    |
| `collapseUpsells`    | `true`                                            | Fold upsell / VIP sibling listings into their standard event. `false`, or `TicketmasterCollapseUpsellOptions`.    |
| `images`             | `'all'`                                           | Which images a resource keeps: `'all'`, `'none'`, or a list of picks (`TicketmasterPickImageOptions`).            |
| `getArtistGenres`    | none                                              | Genres of the asking artist, for the same-name guard.                                                             |
| `onQuota`            | none                                              | Called for every response that carries rate-limit headers.                                                        |
| `onRateLimit`        | none                                              | Called for every 429, after classification, before any retry or throw.                                            |

Create one client per key and process: every instance has its own limiter, and several instances
together overrun the key's per-second budget.

Options every call accepts (`TicketmasterCallOptions`):

| Option     | Default        | Meaning                                                                                           |
| ---------- | -------------- | ------------------------------------------------------------------------------------------------- |
| `refresh`  | `false`        | Network first; the stored copy is replaced only on success and may answer when the request fails. |
| `priority` | `'foreground'` | `'background'` for work nobody is waiting on: served only when no foreground request is queued.   |

## Methods

| Method                                   | Returns                                    | Notes                                                                              |
| ---------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------- |
| `searchEvents(query, options?)`          | `TicketmasterPage<TicketmasterEvent>`      | One page of `/events`.                                                             |
| `listEvents(query, options?)`            | `TicketmasterEventList`                    | Reads pages until a short one, `maxItems`, or the deep-paging cap.                 |
| `getEventsByAttraction(ids, options?)`   | `TicketmasterEventList`                    | Upcoming events of one or many attractions; ids are folded into requests of 50.    |
| `getEventsNear(center, options?)`        | `TicketmasterEventList`                    | Default: one request of 100, `sort: 'relevance,desc'`.                             |
| `getEventsByVenue(venueId, options?)`    | `TicketmasterEventList`                    | Default `sort: 'date,asc'`.                                                        |
| `getEvent(id, options?)`                 | `TicketmasterEvent \| null`                | `null` means gone (404 / 410) and nothing else.                                    |
| `countEventsByVenue(venueIds, options?)` | `Record<string, number>`                   | Upcoming-event tallies per venue, counted from `/events` with the upsell collapse. |
| `searchAttractions(keyword, options?)`   | `TicketmasterPage<TicketmasterAttraction>` | `size` defaults to 20.                                                             |
| `getAttraction(id, options?)`            | `TicketmasterAttraction \| null`           |                                                                                    |
| `searchVenues(keyword, options?)`        | `TicketmasterPage<TicketmasterVenue>`      | `countryCode` biases the ranking toward one market.                                |
| `getVenuesNear(center, options?)`        | `TicketmasterPage<TicketmasterVenue>`      |                                                                                    |
| `getVenue(id, options?)`                 | `TicketmasterVenue \| null`                |                                                                                    |
| `resolveAttraction(artist, options?)`    | `TicketmasterAttractionMatch \| null`      | See [Artist matching](#artist-matching).                                           |
| `getEventsForArtist(artist, options?)`   | `TicketmasterArtistEvents`                 | Resolve, then events; else the keyword fallback.                                   |
| `getQuota()`                             | `TicketmasterQuotaSnapshot \| null`        | The last reading of the rate-limit headers in this instance.                       |
| `quotaBlockedUntil()`                    | `number`                                   | Epoch ms until which the instance refuses calls after a spent day quota, else 0.   |
| `reset()`                                | `void`                                     | Drops the instance's session state. The injected cache is yours to clear.          |

List options (`TicketmasterListOptions`, on every method that returns a `TicketmasterEventList`):

| Option            | Default                      | Meaning                                                |
| ----------------- | ---------------------------- | ------------------------------------------------------ |
| `maxItems`        | drain to the deep-paging cap | Stop after this many items, rounded up to whole pages. |
| `collapseUpsells` | the client's                 | Per-call override.                                     |
| `includeUndated`  | `true`                       | Keep events that have no date yet (they come last).    |

`getEventsByAttraction` and `getEventsForArtist` add `near`, `countryCode` and `upcomingOnly`
(default `true`); `getEventsForArtist` adds `keywordFallback` (default `true`).

`TicketmasterEventQuery` (for `searchEvents` and `listEvents`): `keyword`, `attractionId`,
`venueId`, `near`, `countryCode`, `startDateTime`, `endDateTime`, `upcomingOnly`, `sort`, `size`
(1 to 200, default 100), `page`, `segmentId`, and `extra` for documented parameters the type does
not model.

```ts
import { createTicketmasterClient, pickTicketmasterImage } from 'music-api-toolkit/ticketmaster';

const ticketmaster = createTicketmasterClient({ apiKey: 'YOUR_TICKETMASTER_API_KEY' });

const nearby = await ticketmaster.getEventsNear(
  { latitude: 51.5072, longitude: -0.1276, radius: 40, unit: 'km' },
  { upcomingOnly: true },
);
for (const event of nearby.events) {
  const image = pickTicketmasterImage(event.images, { minWidth: 600, ratio: '16_9', excludeFallback: true });
  console.log(event.name, event.start.localDate, image?.url, image?.attribution);
}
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
  platinum, package, lounge, suite, upgrade, hospitality, meet & greet, fast track, shuttle,
  parking, …).
- An upsell **without** a standard sibling survives, flagged `isPackageListing`: usually the
  standard sale sold out and was delisted, and this is the only listing left of a real show.
- Unless it is a pure add-on (`TICKETMASTER_ADDON_PATTERN`: vinyl room, shuttle, parking, "ticket not
  included"): a sold-out show's parking listing would otherwise pose as a tour date.
  A real act whose name matches that pattern is dropped too when it stands alone;
  `dropOrphanAddOns: false` or a pattern of your own is the remedy.
- An upsell is never folded onto a different artist playing the same city that day.
- `getEvent` cannot build `packages` on its own: the single-event endpoint knows nothing about
  sibling listings.

`collapseUpsells: false` (client or call) returns the listings as the API publishes them.
`{ upsellPattern, addOnPattern, dropOrphanAddOns }` replaces the patterns. The detection is
pattern matching on names seen in the wild; a provider can change its naming at any time.

## Rate limits: quota vs throttle

A key has two budgets, and they fail differently:

|                       | Per-second throttle ("spike arrest")                                               | Day quota                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Published figure      | 5 a second (getting-started text) or 2 (FAQ)                                       | 5 000 calls a day by default                                                              |
| The library's default | 2 a second, 500 ms apart                                                           | Reads the `Rate-Limit*` headers of every response                                         |
| On a 429              | Every lane pauses 1 s; the request is re-sent up to 3 times, waiting 2 s, 4 s, 6 s | Nothing is re-sent: nothing succeeds before the reset, and each attempt would still count |
| What you see          | Usually nothing; `RateLimitError` after the last re-send                           | `TicketmasterQuotaError` with `resetAt`, on that call and on every later one until then   |
| `onRateLimit` `kind`  | `'spike'`                                                                          | `'quota'`                                                                                 |

After a spent quota the instance refuses calls **without sending** until the reset
(`quotaBlockedUntil()`). The block lives in that instance only. A 429 whose body cannot be
classified is `kind: 'unknown'` and treated like a throttle with a 1.5 s pause.

`rateLimit` (`TicketmasterRateLimitConfig`):

| Option                 | Default                     | Meaning                                                                                 |
| ---------------------- | --------------------------- | --------------------------------------------------------------------------------------- |
| `maxPerSecond`         | `2`                         | Dispatches per sliding second. The conservative published figure.                       |
| `minSpacingMs`         | `ceil(1000 / maxPerSecond)` | Minimum gap between two dispatches: a full window fired back to back is itself a burst. |
| `spikeCooldownMs`      | `1000`                      | Pause of every lane after a per-second 429.                                             |
| `unknownCooldownMs`    | `1500`                      | Pause after a 429 with no classifiable body.                                            |
| `maxThrottleRetries`   | `3`                         | Re-sends of one request after a non-quota 429.                                          |
| `throttleRetryBaseMs`  | `2000`                      | Base of the linear wait between those re-sends (base × attempt).                        |
| `quotaBlockFallbackMs` | 30 minutes                  | Quota block when a day-budget 429 carries no usable reset.                              |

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
primarily in response to direct user actions: use `priority: 'background'` sparingly.

## Paging

The API refuses `size * page >= 1000`: nothing past item 1 000 can be read. The list methods read
100 per page until a short page, `maxItems`, or that cap, and report `truncated: true` when the
read stopped before the last page. "The list ends here" and "the read stopped here" are different
facts. A page past the cap is refused before it is sent (`TicketmasterDeepPagingError`), because
the API answers it with a 400 that still costs a unit of the quota. `maxPagesFor(size)` gives the
number of readable pages: 10 at 100, 5 at 200.

Narrow a query that hits the cap (a country, a date window, `upcomingOnly`) instead of paging
deeper.

## Caching

`ttl` (`TicketmasterTtlConfig`):

| Key                    | Default | Covers                                                                        |
| ---------------------- | ------- | ----------------------------------------------------------------------------- |
| `events`               | 3 h     | Event lists (by attraction, location, venue) and venue counts.                |
| `event`                | 3 h     | A single event by id, and its remembered "gone".                              |
| `search`               | 3 h     | Keyword searches (events, attractions, venues); held in instance memory only. |
| `attractionCandidates` | 7 d     | Attraction candidates behind `resolveAttraction`.                             |
| `attractionMiss`       | 24 h    | An empty candidate list: an artist gains an attraction with a tour.           |
| `emptyArtistEvents`    | 6 h     | An empty keyword-fallback result.                                             |
| `venues`               | 6 h     | Venue lists near a point, single venues, single attractions.                  |

- The defaults are hours on purpose, and none for Event Content is above 24 hours: the terms
  allow caching it only "for reasonable periods".
- `resolveAttraction` caches the **candidate list**, never the verdict. The matcher runs on every
  call with whatever identity you pass, so two same-name artists share one request and still get
  different answers.
- **Stale-if-error** is on: when a request fails, a stored copy up to `staleIfErrorMs` old (24
  hours) answers instead. It never applies after a 401 or 403 (a rejected key), and `0` disables
  it.
- A list that needed several requests of which some failed is never cached
  (`TicketmasterIncompleteResultError`).
- The API key never appears in a cache key.
- If Ticketmaster asks you to remove Event Content, `cache.clear(['ticketmaster:'])` on the cache
  you passed plus `reset()` on the client drops everything this module holds.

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
  contract; an unknown body degrades to the `unknown` throttle.

Each of these degrades to a safe default when the behaviour changes (no match, no collapse, an
unknown throttle), never to a wrong positive.

## Other exports

| Export                                                                                           | Does                                                        |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `matchAttraction`, `isSameArtistName`, `isTributeAct`, `isNamesakeEvent`                         | The matching rules as pure functions.                       |
| `genresConflict`, `genresOverlap`, `hasDiscriminativeGenre`                                      | The genre rules.                                            |
| `collapseUpsells`, `isUpsellName`, `packageLabel`                                                | The upsell rules.                                           |
| `pickTicketmasterImage(images, options?)`                                                        | One image for a slot of a known width.                      |
| `eventStartMs`, `compareEventsByStart`                                                           | Start instant and ordering.                                 |
| `distanceKm(lat1, lon1, lat2, lon2)`                                                             | Great-circle distance in kilometres.                        |
| `dedupeVenues(venues)`                                                                           | Merges duplicate venue records.                             |
| `maxPagesFor(size)`                                                                              | Readable pages under the deep-paging cap.                   |
| `parseTicketmasterRateLimitHeaders(headers, now)`                                                | The `Rate-Limit*` headers as a `TicketmasterQuotaSnapshot`. |
| `toTicketmasterEvent`, `toTicketmasterEvents`, `toTicketmasterAttraction`, `toTicketmasterVenue` | Raw payload → neutral model.                                |

## Errors

| Error                                        | When                                                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                | No `apiKey`, an invalid option, a geo circle without finite numbers.                                          |
| `TicketmasterQuotaError`                     | The day quota is spent (extends `RateLimitError`; `resetAt`).                                                 |
| `RateLimitError`                             | A per-second 429 that survived the re-sends.                                                                  |
| `TicketmasterDeepPagingError`                | A page past the deep-paging cap, refused before sending (`size`, `page`).                                     |
| `TicketmasterIncompleteResultError`          | A list that needed several requests, some of which failed. `partial` may be shown; never keep it as the list. |
| `HttpError`                                  | Any other non-ok status: 401 for a bad key, 400 for a bad parameter, 5xx after the re-send.                   |
| `TimeoutError`, `NetworkError`, `ParseError` | No answer in time, a failed connection, an ok answer that is not JSON.                                        |

Error URLs are redacted to origin and path, and the key is scrubbed from a network error's cause:
the API key does not reach a message or a log.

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
  order to provide the service you are providing." The defaults here are hours and the stale
  window is 24 hours; do not raise them into an archive.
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
- **Quota.** 5 000 calls a day by default, per key.
- Ticketmaster is a trademark of its owner. This library is not affiliated with, endorsed or
  sponsored by Ticketmaster or Live Nation.
