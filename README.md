[![npm](https://img.shields.io/npm/v/music-api-toolkit?logo=npm&color=ce421b)](https://www.npmjs.com/package/music-api-toolkit)
[![downloads](https://img.shields.io/npm/dt/music-api-toolkit?logo=npm&color=ce421b)](https://www.npmjs.com/package/music-api-toolkit)

# music-api-toolkit

Apple Music catalog, artist identity and concerts in one fetch-based TypeScript toolkit.

Typed clients for the Apple Music API catalog (a developer token, no user login, no MusicKit JS),
Wikidata, Wikipedia, MusicBrainz and the Ticketmaster Discovery API, joined by identifier instead
of by name. An Apple Music artist id leads to its Wikidata item, its MusicBrainz id (MBID) and its
Wikipedia articles; the articles give a biography and pageview popularity; the MusicBrainz id finds
the artist's Ticketmaster attraction and its concerts. Each client also works on its own.

For developers who build music apps and services on Node.js, React Native/Expo or in the browser.
The clients run on those platforms technically; whether your use on a platform, and for your
purpose, is covered by your agreement with each provider is yours to check
([Terms you accept](#terms-you-accept)), Apple's above all.

Zero runtime dependencies. ESM and CommonJS builds with type declarations.

> This is an unofficial library. It is not affiliated with, endorsed or sponsored by Apple Inc.,
> Ticketmaster / Live Nation, the Wikimedia Foundation or the MetaBrainz Foundation. It ships no API
> key and no token: you bring your own and you are bound by each provider's terms
> ([Terms you accept](#terms-you-accept)).

## Contents

- [Why id-first](#why-id-first)
- [Install](#install)
- [Requirements](#requirements)
- [What you need from each provider](#what-you-need-from-each-provider)
- [Wikipedia biography and pageviews for an artist, without an API key](#wikipedia-biography-and-pageviews-for-an-artist-without-an-api-key)
- [The whole chain, with keys](#the-whole-chain-with-keys)
- [Modules](#modules)
- [Apple Music API without a user token](#apple-music-api-without-a-user-token)
- [Apple Music artist id to MusicBrainz id (MBID)](#apple-music-artist-id-to-musicbrainz-id-mbid)
- [Ticketmaster Discovery API client: concerts for an artist by MusicBrainz id](#ticketmaster-discovery-api-client-concerts-for-an-artist-by-musicbrainz-id)
- [Results and errors](#results-and-errors)
- [Rate limits and caching](#rate-limits-and-caching)
- [Per-call options](#per-call-options)
- [Privacy and data flows](#privacy-and-data-flows)
- [Showing Wikipedia text](#showing-wikipedia-text)
- [Stability](#stability)
- [Terms you accept](#terms-you-accept)
- [Development](#development)
- [Licence and trademarks](#licence-and-trademarks)

## Why id-first

Artist names are not unique, and a name search on Wikipedia or Ticketmaster returns whichever
artist of that name is best known: that is how an app shows one artist's biography, popularity or
tour under another artist's picture. The lookups here start from an identifier instead: the Apple
Music artist id leads to one Wikidata item, the item names its Wikipedia articles and its
MusicBrainz id, and the MusicBrainz id selects the Ticketmaster attraction. Where a name has to be
used, the match is opt-in (the identity bridge's `allowNameMatch`) or guarded (the Ticketmaster
name match and keyword fallback, checked against the artist's genres when you supply them), and
the result says how it was reached (`matchedBy`, `source`).

## Install

```sh
npm install music-api-toolkit
```

## Requirements

- **Node.js 20 or later**, React Native / Expo, or a browser. The library uses the platform
  `fetch`; every client that sends requests also accepts a `fetch` of your own.
- **ESM or CommonJS.** `import` and `require('music-api-toolkit')` both work. The snippets below
  use `import` and top-level `await`: run them as ES modules (a `.mjs` file, or `"type": "module"`
  in your `package.json`), or wrap them in an `async` function.
- **TypeScript.** The subpath imports (`music-api-toolkit/apple-music`, …) need
  `moduleResolution` `bundler`, `node16` or `nodenext`; under `node10` (`"node"`) only the root
  import resolves. Everything is also exported from the root entry. The declarations need neither
  the DOM lib nor `@types/node`; the snippets use `console`, which needs one of the two.
- **React Native.** Subpath imports need a Metro that resolves package `exports`; where it does
  not, import from the root entry. Developer-token signing needs WebCrypto (`crypto.subtle`),
  which React Native does not have: sign on a server or at build time.
- **Browsers.** A page cannot set the `User-Agent` header. Wikimedia requests also carry
  `Api-User-Agent`, which Wikimedia reads; MusicBrainz has no such header and receives the
  browser's string, which does not meet its User-Agent rule: call MusicBrainz from a server or a
  native app. An API key or token in a web bundle is readable by every visitor.

## What you need from each provider

- **Wikimedia (Wikidata, Wikipedia, pageviews): no key.** A User-Agent with your application's
  name, version and a contact (a URL or an e-mail address), which you pass as
  `{ name, version, contact }`. Rules:
  [User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy).
- **MusicBrainz: no key.** The same User-Agent. Non-commercial use is free; for commercial use
  MusicBrainz points to its
  [supporter plans](https://metabrainz.org/supporters/account-type). Rules:
  [MusicBrainz API](https://musicbrainz.org/doc/MusicBrainz_API).
- **Apple Music: a developer token**, a JWT you sign with a MusicKit private key (a `.p8` file).
  The key is created in your own Apple Developer account, which needs a paid Apple Developer
  Program membership; Apple's developer documentation describes the steps. How to sign, and how
  an app receives a token without holding the key:
  [docs/apple-music.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/apple-music.md#getting-a-developer-token).
  Rules:
  [Apple Developer Program License Agreement](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/).
- **Ticketmaster: an API key**, registered by you on the Ticketmaster Developer Portal; each user
  registers their own. The key travels in every request URL, so a key shipped inside an app or
  web bundle is public:
  [docs/ticketmaster.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/ticketmaster.md#getting-an-api-key).
  Rules: [API Terms of Use](https://developer.ticketmaster.com/support/terms-of-use/).

## Wikipedia biography and pageviews for an artist, without an API key

From an Apple Music artist id to the Wikipedia biography and the all-time pageview total. Wikimedia
asks for no key, only a User-Agent with your contact:

```ts
import {
  WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
  createIdentityBridge,
  createWikidataClient,
  createWikimediaClient,
  createWikipediaClient,
} from 'music-api-toolkit';

// Wikimedia requires a User-Agent that names your application and a contact.
const userAgent = { name: 'my-app', version: '1.0.0', contact: 'https://example.org/contact' };
const wikimedia = createWikimediaClient({ userAgent }); // one per process: its limits are per instance
const identity = createIdentityBridge({ wikidata: createWikidataClient({ wikimedia }) });
const wikipedia = createWikipediaClient({
  wikimedia,
  biography: { cleanup: { en: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP } },
});

// A placeholder: put the number at the end of an artist's Apple Music URL here.
const found = await identity.getArticleTitles('1000000001');
if (found === null) {
  console.log('No Wikipedia article is linked to this Apple Music artist id.');
} else {
  const biography = await wikipedia.getBiography({ titles: found.titles });
  const pageviews = await wikipedia.getPageviewTotal({ titles: found.titles });
  console.log(biography?.text, biography?.attribution.articleUrl, pageviews.total);
}
```

The bridge and the Wikipedia client read the English edition by default (`languages: ['en']`).
Pass `languages: ['en', 'de']` to both for more editions: the biography comes from the first
edition with a long enough text (`preferredLength`), else from the one with the longest, and the
pageview total sums all of them. Showing the text needs an attribution line:
[Showing Wikipedia text](#showing-wikipedia-text).

## The whole chain, with keys

The same artist through all five providers. Apple Music needs a developer token and Ticketmaster an
API key ([What you need](#what-you-need-from-each-provider)):

```ts
import {
  WIKIPEDIA_DE_BIOGRAPHY_CLEANUP,
  WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
  createAppleMusicClient,
  createIdentityBridge,
  createMusicBrainzClient,
  createTicketmasterClient,
  createWikidataClient,
  createWikimediaClient,
  createWikipediaClient,
  isRateLimitError,
} from 'music-api-toolkit';

const userAgent = { name: 'my-app', version: '1.0.0', contact: 'https://example.org/contact' };
const languages = ['en', 'de'];
const wikimedia = createWikimediaClient({ userAgent });
const identity = createIdentityBridge({
  wikidata: createWikidataClient({ wikimedia }),
  musicBrainz: createMusicBrainzClient({ userAgent }),
  languages,
});
const wikipedia = createWikipediaClient({
  wikimedia,
  languages,
  biography: { cleanup: { en: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP, de: WIKIPEDIA_DE_BIOGRAPHY_CLEANUP } },
});
const appleMusic = createAppleMusicClient({ token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN' });
const ticketmaster = createTicketmasterClient({ apiKey: 'YOUR_TICKETMASTER_API_KEY' });

const appleArtistId = '1000000001';
try {
  const artist = await appleMusic.getArtist(appleArtistId);
  if (artist === null) throw new Error('This storefront does not carry the artist.');

  // Apple Music artist id -> Wikidata item, MusicBrainz id, Wikipedia article titles
  const { status, links } = await identity.resolveArtistLinks(appleArtistId, {
    musicBrainzMode: 'when-unbridged-or-no-mbid',
  });
  if (status !== 'found') throw new Error(`No Wikidata item for this artist (${status}).`);

  // Wikipedia biography and all-time pageviews of exactly those articles
  const biography = await wikipedia.getBiography({ titles: links.titles });
  const pageviews = await wikipedia.getPageviewTotal({ titles: links.titles });

  // MusicBrainz id -> Ticketmaster attraction -> upcoming events
  const concerts = await ticketmaster.getEventsForArtist({
    name: artist.attributes.name,
    mbid: links.mbid,
  });

  console.log(biography?.text, pageviews.total, concerts.events.length);
} catch (error) {
  if (!isRateLimitError(error)) throw error;
  console.error(`Throttled; try again in ${String(error.retryAfterMs ?? 'a few')} ms.`);
}
```

## Modules

Every module is a subpath export; the root entry re-exports all of them.

| Import                           | What it does                                                                                                        | Needs                        | Docs                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `music-api-toolkit/apple-music`  | Apple Music catalog: search, charts, artists, albums, songs, playlists, music videos, previews; token signing       | Apple Music developer token  | [apple-music.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/apple-music.md)   |
| `music-api-toolkit/identity`     | Apple Music artist id → Wikidata item, MusicBrainz id, Wikipedia titles; same-name clean-up for search results      | User-Agent with your contact | [identity.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/identity.md)         |
| `music-api-toolkit/wikipedia`    | Biography extract with attribution data, pageviews per article and summed across language editions, spike measure   | User-Agent with your contact | [wikipedia.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/wikipedia.md)       |
| `music-api-toolkit/ticketmaster` | Discovery API: events, attractions, venues; attraction resolve by MusicBrainz id; upsell collapse                   | Ticketmaster API key         | [ticketmaster.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/ticketmaster.md) |
| `music-api-toolkit/wikidata`     | Item lookup by external id, entity search, sitelinks, labels, claims, genres                                        | User-Agent with your contact | [wikidata.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/wikidata.md)         |
| `music-api-toolkit/musicbrainz`  | The two lookups the bridge needs: artist ids by URL, URL relations of an artist                                     | User-Agent with your contact | [musicbrainz.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/musicbrainz.md)   |
| `music-api-toolkit/wikimedia`    | The one request gate for every Wikimedia host: User-Agent, concurrency lanes, budgets, the pause after a throttle   | User-Agent with your contact | [wikimedia.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/wikimedia.md)       |
| `music-api-toolkit/core`         | Errors and their guards, the `Cache` contract and the in-memory default, and the building blocks for another client | nothing                      | [core.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/core.md)                 |

Every module page ends with an "Unverified against the live API" section: what the library takes
from provider documentation or from observation and has not checked against the live service.
Read it for the modules you use. Runnable scripts are in
[examples/](https://github.com/scorpio-99/music-api-toolkit/blob/main/examples/README.md).

Every name a provider module exports carries its provider, so the root entry has no clashes and a
name tells you where it comes from. Factories are `create<Provider>Client` (`createIdentityBridge`). Helpers that
work on a value are named after what they give, provider first (`appleMusicArtworkUrl`,
`wikidataItemIdOf`, `ticketmasterDistanceKm`, `ticketmasterGenresConflict`); helpers that do
something start with the verb (`flattenAppleMusicSong`, `pickTicketmasterImage`,
`cleanWikipediaBiographyExtract`; `bestWikidataClaim` is the one adjective); guards and tests
start with `is` (`isRateLimitError`, `isTicketmasterTributeAct`). Constants are
`<PROVIDER>_<NAME>` (`APPLE_MUSIC_DEFAULT_TTL`); core's own have no provider
(`DEFAULT_TIMEOUT_MS`).

## Apple Music API without a user token

The catalog endpoints of the Apple Music API (`/v1/catalog/{storefront}/…`) accept a developer
token alone. `createAppleMusicClient` covers them: search and search suggestions, charts, artists
with their views, albums, songs, playlists, music videos, genres, storefronts and 30-second
previews. There is no Music User Token, no library access and no playback in this package.
Apple's agreement limits what catalog data may be used for, and where
([Terms you accept](#terms-you-accept)): read it before you build on this client.

```ts
import { appleMusicArtworkUrl, createAppleMusicClient } from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({
  token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN',
  storefront: 'gb',
});

const results = await appleMusic.search('example artist', { types: ['artists'], limit: 5 });
for (const artist of results.artists.data) {
  const image = appleMusicArtworkUrl(artist.attributes.artwork, 300);
  console.log(artist.id, artist.attributes.name, image);
}
```

The developer token is a JWT you sign with the private key of your own Apple Developer Program
membership. `signAppleMusicDeveloperToken` does that with WebCrypto;
[docs/apple-music.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/apple-music.md#getting-a-developer-token)
explains where the key comes from, where to sign, and how an app receives a token without
holding the key.

## Apple Music artist id to MusicBrainz id (MBID)

```ts
import { createIdentityBridge } from 'music-api-toolkit/identity';
import { createMusicBrainzClient } from 'music-api-toolkit/musicbrainz';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const userAgent = 'my-app/1.0.0 (https://example.org/contact)';
const identity = createIdentityBridge({
  wikidata: createWikidataClient({ wikimedia: createWikimediaClient({ userAgent }) }),
  musicBrainz: createMusicBrainzClient({ userAgent }),
});

const result = await identity.resolveArtistLinks('1000000001', {
  musicBrainzMode: 'when-unbridged-or-no-mbid',
});
console.log(result.status, result.links.mbid, result.links.qid, result.links.titles);
```

The bridge searches Wikidata for the item whose "Apple Music artist ID" statement (P2850) equals
the id and reads the MusicBrainz artist id (P434) and the Wikipedia sitelinks from that item. When
no item carries the Apple id, it can ask MusicBrainz for the artist behind the Apple Music URL. See
[docs/identity.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/identity.md).

## Ticketmaster Discovery API client: concerts for an artist by MusicBrainz id

```ts
import { createTicketmasterClient } from 'music-api-toolkit/ticketmaster';

const ticketmaster = createTicketmasterClient({ apiKey: 'YOUR_TICKETMASTER_API_KEY' });

const { source, events } = await ticketmaster.getEventsForArtist(
  { name: 'Example Artist', mbid: '11111111-2222-4333-8444-555555555555' },
  { maxItems: 20 },
);
for (const event of events) {
  const day = event.start.localDate ?? 'date to be announced';
  console.log(source, day, event.name, event.venue?.name, event.url);
}
```

The client finds the attraction whose MusicBrainz link carries the id and lists its upcoming
events; without such an attraction it falls back to a keyword search guarded by name and genre
(`source` says which answered). The key travels in every request URL, so a key inside an app or
web bundle is public: see
[docs/ticketmaster.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/ticketmaster.md#getting-an-api-key).

## Results and errors

- **Results are read-only.** Result types are `readonly`. A value a client stores in its cache is
  deep-frozen, and a result built from it may be the very object another caller holds: copy before
  you change one.
- **Absent means `null`.** A single resource read by id that does not exist answers `null` (Apple
  Music, Ticketmaster, MusicBrainz, `WikimediaClient.getJson`). The exceptions, each documented on
  its page: Wikidata `getClaims` and `getGenres` answer `[]` for an item without such statements
  (or without the item); Wikipedia pageviews for a title without data are a series with
  `total: 0`; an Apple Music relationship of a missing parent is `{ data: [], missing: true }`;
  `resolveArtistLinks` answers a lookup no route could complete with `status: 'failed'` instead of
  rejecting.
- **Errors are classes with guards.** Every error the library raises is a `MusicApiError`:
  `ConfigError` for a bad factory configuration, `HttpError` (and `RateLimitError` for a throttle
  answer) with `status` and `retryAfterMs`, `TimeoutError`, `NetworkError`, `ParseError` for an
  answer that is not the promised document, `StalledError` while a stall breaker is open. Invalid
  call arguments are a `TypeError` or `RangeError`. Test with the guards (`isRateLimitError`,
  `isHttpError(error, 404)`, …): `instanceof` holds only within one copy of the package, and an
  app that loads both the ESM and the CommonJS build has two. Match on the class, `status` and
  `code`, never on the message. See
  [docs/core.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/core.md).

## Rate limits and caching

Each client paces its own requests, per instance, with defaults taken from what its provider
publishes (Apple publishes no figure). Nothing is shared between two instances or two processes:
create one client per provider and process, and share it.

- **Wikimedia:** one Action API request at a time across all hosts; two REST and one metrics
  request at once (three together, the published REST limit); at most 4 requests a second and 180
  a minute. A 429 or 503 is not re-sent: it rejects with `RateLimitError` and pauses the client for
  `Retry-After`, else 5 s doubling to 60 s.
  [wikimedia.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/wikimedia.md)
- **MusicBrainz:** one request at a time, 1,100 ms apart (an interval under 1,000 ms is refused).
  Nothing is re-sent; a declined request pauses the client for its `Retry-After`.
  [musicbrainz.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/musicbrainz.md)
- **Apple Music:** 6 requests at once, up to 3 attempts on 429, 500, 502, 503 and 504. A 429 or
  503 pauses every request of the client for `Retry-After`, else 500 ms doubling up to 60 s; a
  pause longer than 10 s is not waited out: the call fails at once with its `retryAfterMs`, and
  calls made during the pause reject unsent. The rate limit is undocumented.
  [apple-music.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/apple-music.md)
- **Ticketmaster:** 2 requests a second, 500 ms apart. A failed or throttled request is sent again
  a few times behind one pause of the whole client; a spent day quota refuses calls unsent until
  it resets (`TicketmasterQuotaError`); a read past item 1,000 is refused
  (`TicketmasterDeepPagingError`).
  [ticketmaster.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/ticketmaster.md)

Every client that sends requests also takes `maxQueueMs` (off by default): a request that waits
longer for its turn rejects with `TimeoutError` (`queued: true`) without being sent. A stall
breaker (on by default) rejects calls with `StalledError` for 10 s after two sent requests in a
row timed out or lost their connection. Every limit is an option; the module pages list them.

Caching follows one rule in every module that caches:

- no `cache` option: the client creates an in-memory cache of its own (`createMemoryCache()`: at
  most 500 entries and 16 MiB, the least recently used goes first);
- `cache: false`: nothing is stored; concurrent identical calls still share one request;
- `cache: yourCache`: any object that implements the `Cache` interface, for example an adapter
  over your app's persistent store.
  [docs/core.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/core.md#the-cache-contract)
  has the contract and a complete adapter that deletes expired entries.

A thrown error is never cached. A definitive miss (`null`) is cached as a stored miss, and a
stored miss never answers a failure. TTL overrides are one `ttl` object per client whose fields
end in `Ms`; `refresh: true` on a read goes to the network.

Whether a FAILED read may be answered from an older stored copy is one setting on every caching
client, `staleOnError`: `'never'` (the failure is thrown), `'reads'` (a read without `refresh` may
be answered from a copy) or `'reads-and-refresh'` (a failed `refresh` may be as well). The
defaults differ by module:

| Module          | `staleOnError` default | Oldest copy that may answer (`ttl.maxStaleMs`) | How you learn of it                    |
| --------------- | ---------------------- | ---------------------------------------------- | -------------------------------------- |
| Wikidata        | `'never'`              | 30 days, when switched on (also per read)      | `onStale`                              |
| Wikipedia       | `'never'`              | 30 days, when switched on                      | `onStale`                              |
| Apple Music     | `'never'`              | 24 hours, when switched on                     | `onStale`                              |
| Identity bridge | `'reads'`              | 30 days: the last complete result              | `stale: true`, `staleAgeMs`, `onStale` |
| Ticketmaster    | `'reads'`              | 24 hours, which is also the most it accepts    | `onStale`                              |

In every mode a stored miss never answers a failure, and a 401 or 403 from Apple Music or
Ticketmaster is never answered from a copy. The identity bridge reads the Wikidata parts of a
result with `staleOnError: 'never'`, whatever the Wikidata client was created with. The rule is in
[docs/core.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy).

Default lifetimes are short: no Apple Music default is longer than 24 hours, and the Ticketmaster
client refuses a lifetime above 24 hours for what it treats as Event Content (`ConfigError`). That
ceiling bounds what answers a read; it deletes nothing from a store of yours. To drop what a
Ticketmaster client holds, call its `reset()`: it empties the client's own memory and its cache
(all of a cache the client created, the `ticketmaster:` keys of one you passed in).

## Per-call options

Every read method takes an optional options object as its last argument. What each module accepts
there (✓):

| Option                                    | Wikimedia | MusicBrainz | Wikidata | Wikipedia | Identity | Apple Music | Ticketmaster |
| ----------------------------------------- | --------- | ----------- | -------- | --------- | -------- | ----------- | ------------ |
| `priority`: `'high'`, `'normal'`, `'low'` | ✓         | ✓           | ✓        | ✓         | ✓        | ✓           | ✓            |
| `ticket` (from `createQueueTicket`)       | ✓         | ✓           | ✓        | ✓         | ✓        | ✓           | ✓            |
| `maxQueueMs` (replaces the client's)      | ✓         | ✓           | ✓        | ✓         | ✓        | ✓           | ✓            |
| `refresh` (skip the stored answer)        |           |             | ✓        | ✓         | ✓        | ✓           | ✓            |
| `timeoutMs` (replaces the client's)       | ✓         | ✓           |          |           |          |             |              |
| `staleOnError` (replaces the client's)    |           |             | ✓        |           |          |             |              |
| `cache`: `false` or `{ ttlMs }`           |           |             |          |           |          | ✓           |              |
| `retry`: lower re-send bounds             |           |             |          |           |          |             | ✓            |
| `storefront`, `language`                  |           |             |          |           |          | ✓           |              |

The rule behind the gaps: `timeoutMs` per call only on the two transport clients, which cache
nothing (Wikidata, Wikipedia and the identity bridge send through them; Apple Music and
Ticketmaster take a timeout in their configuration); `refresh` on every module that caches;
`cache`, `retry` and `staleOnError` only where that module's behaviour makes a per-call value
meaningful. A few reads take more: the Wikipedia pageview reads `now`, the Ticketmaster list reads
`maxItems`, `collapseUpsells` and `includeUndated`. Paging follows each provider's own words:
Apple Music `limit`, `offset` and `maxPages`; Ticketmaster `size`, `page` and `maxItems`. A wrong
value is a `TypeError` or `RangeError` before anything is sent. Each module page has the full list
with defaults.

## Privacy and data flows

What follows describes the library, not legal duties; which duties follow for your app is yours to
check.

- **Nothing goes anywhere but the providers.** The library sends requests only to the provider
  hosts (or the `baseUrl` you configure) and collects nothing itself: no telemetry, and the
  default logger is silent. Each provider receives your User-Agent (Wikimedia, MusicBrainz), your
  developer token (Apple Music) or your API key (Ticketmaster).
- **The providers see your users.** Run on a device, every request gives the provider the
  device's IP address together with what the call asks: a search term (Apple Music search,
  Ticketmaster keyword search, Wikidata entity search), an artist id or name, the storefront or
  language, and with a Ticketmaster `near` search the position, rounded to 2 decimal places
  (about 1.1 km) by default (`coordinateDecimals`).
- **Cache keys hold what was asked.** A key can contain a search term, an artist name or a rounded
  position, and so can `StaleAnswerEvent.key` (passed to `onStale`); do not log either verbatim.
  Apple Music search keys are handed to the cache with `persist: false`, and Ticketmaster keyword
  searches stay in the client's memory, so a cache that honours `persist: false` keeps typed
  search terms out of durable storage. Ticketmaster `near` lists and the identity name match are
  stored like any other answer: a persistent cache you inject keeps the rounded position and the
  artist name until it deletes the entry.
- **Your contact is public.** The User-Agent contact is sent with every Wikimedia and MusicBrainz
  request and is readable in any app or web bundle that ships it: use a role address or a project
  URL, not a personal address.
- **Credentials in callbacks.** `onUnauthorized` (Apple Music) receives the rejected token: do not
  log it.

## Showing Wikipedia text

Wikipedia text is licensed CC BY-SA 4.0. Among the licence's conditions, the ones this library
returns data for are a link to the article, a licence notice and an indication that the text was
modified (a shortened, cleaned extract is modified). `getBiography` returns them as
`attribution`: `articleUrl`, `license` (`id`, `name`, `url`), `modified: true` and `truncated`. For
example: "Adapted from the Wikipedia article "Example Artist" (link), licensed CC BY-SA 4.0
(link)."

The library does not handle the licence's other conditions, ShareAlike above all, or the form of
author credit: read the licence and Wikimedia's terms of use for those. `articleUrl` points at the
live article, while the extract may be as old as its cache entry; no revision id is returned. The
text is plain text, not HTML-safe: escape it before you put it into HTML.
[docs/wikipedia.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/wikipedia.md#attribution)
has the details and an example that escapes every value.

## Stability

This package follows Semantic Versioning. Before 1.0, a minor release (0.x → 0.y) may contain
breaking changes and a patch release (0.x.y → 0.x.z) never does; every breaking change is listed
in the [changelog](https://github.com/scorpio-99/music-api-toolkit/blob/main/CHANGELOG.md) with
its replacement.

What the promise covers: everything exported from the root entry and from the seven provider
subpaths (`/wikimedia`, `/wikidata`, `/wikipedia`, `/musicbrainz`, `/identity`, `/apple-music`,
`/ticketmaster`): the factories, every client method and its options, the result types, the error
classes and their guards, the exported helpers and constants.

What may change in a minor release until 1.0 even so: the building blocks on
`music-api-toolkit/core` that the root entry does not re-export (limiters, the throttle, the stall
breaker, `requestJson`, the stale wrapper); the `Cache` contract's optional parts (`persist`,
`shouldPersist`, `quotaBound`); the text of cache keys and of `StaleAnswerEvent.key`; the list of
`kind` values a module reports; error messages (match on the class through its guard, on `status`
and `code`, never on the message); and default values (TTLs, limits, timeouts), which are
documented and may be tuned to the providers' rules.

Anything not exported from an entry point (files under `dist/` reached by a deep import) is
internal and may change in any release.

## Terms you accept

The MIT licence covers this code, not the data the APIs return. The library ships no key and no
token; you bring your own and are bound by each provider's terms. The bullets below summarise the
linked documents as read on 2026-12-09. They are not legal advice, they do not replace reading the
documents, and nothing here says that a particular use is permitted. Each module page repeats the
rules that concern it.

**Apple Music**
([Apple Developer Program License Agreement](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/),
[Apple Music Identity Guidelines](https://marketing.services.apple/apple-music-identity-guidelines),
[Guidelines for Using Apple Trademarks and Copyrights](https://www.apple.com/legal/intellectual-property/guidelinesfor3rdparties.html))

- The developer token is signed with a key of your own Apple Developer Program membership. Never
  commit or share the `.p8` key or a token: section 2.8 of the agreement rules out sharing access
  mechanisms (keys, tokens) with third parties.
- Section 3.3.6(D): "You agree not to call the MusicKit APIs or use MusicKit JS (or otherwise
  attempt to gain information through the MusicKit APIs or MusicKit JS) for purposes unrelated to
  facilitating access to Your end users' Apple Music subscriptions." The same section requires
  following the Apple Music Identity Guidelines and rules out requiring payment for, or indirectly
  monetising, access to Apple Music, and downloading, uploading or modifying MusicKit Content.
- Also 3.3.6(D): "album art and music-related text from the MusicKit API may not be used
  separately from music playback or managing playlists".
- Section 2.8 allows access to Apple Services "only through the mechanisms provided by Apple for
  such access and only for use on Apple-branded products", and rules out a substitute or similar
  service; section 2.6 rules out harvesting data. Read both before you build for another platform
  or store what you read.
- The App Review Guidelines (5.2.5, 4.5.2) ask for a link to the item on Apple Music with a
  preview, and allow cover art and metadata only in connection with playback or playlists, not in
  marketing.
- Per Apple's documentation, a token's `exp` is at most 15,777,000 seconds after its `iat`. The
  rate limit is undocumented; an HTTP 429 is the signal.

**Wikimedia: Wikidata and Wikipedia**
([User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
[API rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits),
[robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy))

- A User-Agent with your client's name, version and a contact (URL or e-mail address) is required.
  Requests without one, or with a generic one, fail with HTTP 403. Never copy a browser's
  User-Agent; browser JavaScript, which cannot set it, sends `Api-User-Agent`.
- The limits for unauthenticated requests: 200 requests a minute with a compliant User-Agent (10
  without), one Action API request at a time, three REST requests at a time, fewer than 5 requests
  a second. The rate limits page calls them new in 2026 and subject to experimentation and change.
- Honour a 429's `Retry-After`, else wait at least 5 seconds or back off exponentially. After a
  request that took more than 1 second to serve, wait 5 seconds before the next.
- High-volume and commercial users are referred to Wikimedia Enterprise.
- Wikidata and pageview data are CC0. Wikipedia text is CC BY-SA 4.0: a re-user shows a link to
  the article and a licence notice and indicates modification, and a shortened extract is a
  modification ([Showing Wikipedia text](#showing-wikipedia-text)).

**MusicBrainz** ([API](https://musicbrainz.org/doc/MusicBrainz_API),
[rate limiting](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting),
[supporter plans](https://metabrainz.org/supporters/account-type))

- "All users of the API must ensure that each of their client applications never make more than
  ONE call per second." Above about one request a second from an IP address, all its requests are
  declined (503).
- A User-Agent of the form `Application name/<version> ( contact-url-or-email )` is required. A
  browser page cannot set it: call MusicBrainz from a server or a native app.
- "Non-commercial use of this web service is free; please see our commercial plans or contact us
  if you would like to use this service commercially."
- Core data (artist ids, URL relations) is CC0. Supplementary data is CC BY-NC-SA 3.0; this
  library does not expose it.

**Ticketmaster** ([API Terms of Use](https://developer.ticketmaster.com/support/terms-of-use/),
last updated 2023-06-27)

- The licence is "non-sublicenseable, non-transferable": each user registers their own API key.
  Selling or sublicensing access is ruled out.
- Do not "Cache or store any Event Content other than for reasonable periods in order to provide
  the service you are providing", and remove Event Content within 24 hours when its owner asks.
  The library's 24-hour ceiling is its own figure; the terms name none.
- No application that "replicates or attempts to replace the unique essential user experience of
  Ticketmaster.com or the Ticketmaster apps", and not "a generic image hosting service".
- Ticketmaster may "rate limit or block applications that make a large number of calls to the API
  that are not primarily in response to direct user actions."
- An application must disclose its data practices in a privacy policy.
- Per Ticketmaster's developer documentation (not the Terms of Use): a default quota of 5,000
  calls a day; 5 requests a second in the getting-started text and 2 in the FAQ (the library uses
  2); a page read must keep `size * page` below 1,000.

## Development

```sh
npm install
npm run check   # lint, format, type checks, tests, build, declaration, package and docs checks
```

Tests never touch the network. See
[CONTRIBUTING.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/CONTRIBUTING.md) and
[SECURITY.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/SECURITY.md).

## Licence and trademarks

[MIT](https://github.com/scorpio-99/music-api-toolkit/blob/main/LICENSE). The licence covers the
code of this library, not the data returned by the APIs it calls.

Apple and Apple Music are trademarks of Apple Inc., registered in the U.S. and other countries.
Ticketmaster, Wikipedia, Wikidata and MusicBrainz are trademarks of their respective owners, and
other names are trademarks of their respective owners. This project is not affiliated with,
endorsed or sponsored by any of them.
