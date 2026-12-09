# music-api-toolkit

Apple Music catalog, artist identity and concerts in one fetch-based TypeScript toolkit.

A typed Apple Music API client for Node.js, React Native/Expo and the browser that needs only a
developer token: no user login, no MusicKit JS. It maps an Apple Music artist id to its Wikidata
entity, MusicBrainz id (MBID) and Wikipedia article by identifier (a name match exists, but only
as an opt-in), and reads Wikipedia biographies and pageview popularity for that article. With the
MusicBrainz id it finds the artist's Ticketmaster attraction and lists the concerts.

Zero runtime dependencies. ESM and CommonJS builds with type declarations.

> This is an unofficial library. It is not affiliated with, endorsed or sponsored by Apple Inc.,
> Ticketmaster / Live Nation, the Wikimedia Foundation or the MetaBrainz Foundation. It ships no API
> key and no token: you bring your own and you are bound by each provider's terms
> ([Terms you accept](#terms-you-accept)).

## Install

```sh
npm install music-api-toolkit
```

The first release to npm is pending; until then, build the package from this repository
(`npm install && npm run build`).

## Quick start

From an Apple Music artist id to the biography, the pageview total and the concerts:

```ts
import {
  createAppleMusicClient,
  createIdentityBridge,
  createMusicBrainzClient,
  createTicketmasterClient,
  createWikidataClient,
  createWikimediaClient,
  createWikipediaClient,
} from 'music-api-toolkit';

// Wikimedia and MusicBrainz require a User-Agent that names your application and a contact.
const userAgent = { name: 'my-app', version: '1.0.0', contact: 'https://example.org/contact' };
const wikimedia = createWikimediaClient({ userAgent }); // one per process
const wikidata = createWikidataClient({ wikimedia });
const musicbrainz = createMusicBrainzClient({ userAgent });
const identity = createIdentityBridge({ wikidata, musicbrainz });
const wikipedia = createWikipediaClient({ wikimedia });
const appleMusic = createAppleMusicClient({ token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN' });
const ticketmaster = createTicketmasterClient({ apiKey: 'YOUR_TICKETMASTER_API_KEY' });

const appleArtistId = '1000000001';
const artist = await appleMusic.getArtist(appleArtistId);
if (artist === null) throw new Error('This storefront does not carry the artist.');

// Apple Music artist id -> Wikidata item, MusicBrainz id, Wikipedia article titles
const { status, links } = await identity.resolveArtistLinks(appleArtistId, {
  musicBrainz: 'when-unbridged-or-no-mbid',
});
if (status !== 'found') throw new Error(`No identity for this artist (${status}).`);

// Wikipedia biography and all-time pageviews of exactly those articles
const biography = await wikipedia.getBiography({ titles: links.titles });
const articles = Object.entries(links.titles).map(([lang, title]) => ({ lang, title }));
const pageviews = await wikipedia.getPageviewTotal(articles);

// MusicBrainz id -> Ticketmaster attraction -> upcoming events
const concerts = await ticketmaster.getEventsForArtist({
  name: artist.attributes.name,
  mbid: links.mbid ?? undefined,
});

console.log(biography?.text, pageviews.total, concerts.events.length);
```

Each step also works on its own. The Wikidata, Wikipedia and MusicBrainz modules need no key at
all, only the User-Agent.

## Modules

Every module is a subpath export; the root entry re-exports all of them.

| Import                           | What it does                                                                                                      | Needs                       | Docs                                                                                              |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------- |
| `music-api-toolkit/apple-music`  | Apple Music catalog: search, charts, artists, albums, songs, playlists, music videos, previews; token signing     | Apple Music developer token | [apple-music.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/apple-music.md)   |
| `music-api-toolkit/identity`     | Apple Music artist id → Wikidata item, MusicBrainz id, Wikipedia titles; same-name clean-up for search results    | User-Agent                  | [identity.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/identity.md)         |
| `music-api-toolkit/wikipedia`    | Biography extract with attribution data, pageviews per article and summed across language editions, spike measure | User-Agent                  | [wikipedia.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/wikipedia.md)       |
| `music-api-toolkit/ticketmaster` | Discovery API: events, attractions, venues; attraction resolve by MusicBrainz id; upsell collapse                 | Ticketmaster API key        | [ticketmaster.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/ticketmaster.md) |
| `music-api-toolkit/wikidata`     | Item lookup by external id, sitelinks, labels, claims, genres                                                     | User-Agent                  | [wikidata.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/wikidata.md)         |
| `music-api-toolkit/musicbrainz`  | The two lookups the bridge needs: artist ids by URL, URL relations of an artist                                   | User-Agent                  | [musicbrainz.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/musicbrainz.md)   |
| `music-api-toolkit/wikimedia`    | The one request gate for every Wikimedia host: User-Agent, concurrency lanes, back-off                            | User-Agent                  | [wikimedia.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/wikimedia.md)       |
| `music-api-toolkit/core`         | Transport, typed errors, limiters, the `Cache` contract and the in-memory default                                 | nothing                     | [core.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/core.md)                 |

Runnable scripts are in [examples/](https://github.com/scorpio-99/music-api-toolkit/blob/main/examples/README.md).

## Apple Music API without a user token

The catalog endpoints of the Apple Music API (`/v1/catalog/{storefront}/…`) accept a developer
token alone. `createAppleMusicClient` covers them: search and search suggestions, charts, artists
with their views, albums, songs, playlists, music videos, genres, storefronts and 30-second
previews. There is no Music User Token, no library access and no playback in this package.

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
[docs/apple-music.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/apple-music.md#getting-a-developer-token) explains where the key comes
from and where to sign.

## Apple Music artist id to MusicBrainz id (MBID)

```ts
import { createIdentityBridge } from 'music-api-toolkit/identity';
import { createMusicBrainzClient } from 'music-api-toolkit/musicbrainz';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const userAgent = 'my-app/1.0.0 (https://example.org/contact)';
const identity = createIdentityBridge({
  wikidata: createWikidataClient({ wikimedia: createWikimediaClient({ userAgent }) }),
  musicbrainz: createMusicBrainzClient({ userAgent }),
});

const result = await identity.resolveArtistLinks('1000000001', {
  musicBrainz: 'when-unbridged-or-no-mbid',
});
console.log(result.status, result.links.mbid, result.links.wikidataQid, result.links.titles);
```

The bridge searches Wikidata for the item whose "Apple Music artist ID" statement (P2850) equals
the id and reads the MusicBrainz artist id (P434) and the Wikipedia sitelinks from that item. When
no item carries the Apple id, it can ask MusicBrainz for the artist behind the Apple Music URL. See
[docs/identity.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/identity.md).

## Why id-first

Artist names are not unique. A catalog holds several artists with the same name, and a name search
on Wikipedia or Ticketmaster returns whichever of them is best known, which is how an app ends up
showing one artist's biography, popularity figure or tour under another artist's picture. The
lookups in this library therefore start from an identifier: the Apple Music artist id leads to one
Wikidata item, that item names its Wikipedia articles and its MusicBrainz id, and the MusicBrainz
id selects the Ticketmaster attraction. Where no identifier leads further and a name has to be
used, the match is opt-in (the identity bridge's `allowNameMatch`) or guarded (the Ticketmaster
client's name match and keyword fallback, checked against the artist's genres when you supply
them), and the result says how it was reached (`matchedBy`, `source`).

## Runtime support

- Node.js 20 or later, React Native / Expo, and browsers. The library uses the platform `fetch`;
  the clients that send requests (Wikimedia, MusicBrainz, Apple Music, Ticketmaster) also accept
  a `fetch` of your own. The Wikidata and Wikipedia clients and the identity bridge send theirs
  through the Wikimedia and MusicBrainz clients you hand them.
- No Node-only and no DOM-only API is used at run time, and the type declarations need no
  platform types: the built declarations compile with `lib: ["ES2022"]` alone, without the DOM
  lib, without `@types/node` and without `skipLibCheck` (`npm run check` verifies it).
- `signAppleMusicDeveloperToken` needs WebCrypto (`crypto.subtle`): Node 20+, Deno, Bun, edge runtimes and
  browsers in a secure context. React Native has none, and a private key must not ship inside an
  app anyway: sign on a server or at build time.
- A browser does not let a page set `User-Agent`. Wikimedia requests therefore also carry
  `Api-User-Agent`; MusicBrainz has no such header and receives the browser's own string.

## Rate limits and caching

Each client paces its own requests, per client instance, with defaults taken from what its
provider publishes. Nothing is shared between two instances or two processes: create one client
per provider and process and share it.

| Provider     | What the library does by default                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wikimedia    | A User-Agent in the required format (required, validated). Action API: 1 request at a time across all hosts. REST: 3. Pageviews: 1. The three lanes run side by side, with at most 4 requests a second and 180 a minute across all of them (a tenth below the published 200; both budgets can be switched off, and `limits.maxConcurrent` adds one ceiling across the lanes) and 250 ms between two starts in one lane. A 429 or 503 rejects with `RateLimitError` and nothing is re-sent; every lane pauses for `Retry-After`, else 5 s, doubling up to 60 s, and one answer never starts a pause longer than 5 minutes. |
| MusicBrainz  | A User-Agent in the required format (required, validated). One request at a time, 1 100 ms apart; an interval under 1 000 ms is refused. Nothing is re-sent. After a declined request every call waits out `Retry-After`; a pause longer than `maxCooldownWaitMs` (10 s) rejects calls unsent.                                                                                                                                                                                                                                                                                                                            |
| Apple Music  | 6 concurrent requests. Up to 3 attempts on 429, 500, 502, 503 and 504 with back-off; a `Retry-After` above the 10 s ceiling is not waited for, the error surfaces (`RateLimitError` for a 429). With `getToken`, a 401 asks for a new token once. Apple documents no rate limit.                                                                                                                                                                                                                                                                                                                                          |
| Ticketmaster | 2 requests a second, 500 ms apart. A request that timed out, lost its connection or was answered 5xx is sent at most twice, a per-second 429 at most four times, with back-off; a spent day quota refuses every call until the reset without sending (`TicketmasterQuotaError`). A read past item 1 000 is refused (`TicketmasterDeepPagingError`).                                                                                                                                                                                                                                                                       |

Every wait is a few milliseconds longer than the figure named (`DEFAULT_RATE_MARGIN_MS`, a margin
against coarse timers). All of these are options; the module pages list them.

Caching follows one rule in every module that caches:

- no `cache` option: the client creates an in-memory cache of its own (`createMemoryCache()`:
  500 entries, the least recently used goes first);
- `cache: false`: nothing is stored; concurrent identical calls still share one request;
- `cache: yourCache`: any object that implements the three-method `Cache` interface, for example
  an adapter over your app's persistent store. [docs/core.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/core.md#the-cache-contract) has
  the contract and a complete adapter.

A thrown error is never cached. A definitive miss (`null`) is cached, and a stored miss never
answers a failure. TTL overrides are one `ttl` object per client whose fields end in `Ms`.

`refresh: true` on a read means the same in every module: go to the network. What a FAILED read
turns into is one setting on every caching client, `staleOnError`: `'never'` (the failure
surfaces), `'reads'` (a read without `refresh` may be answered from an older stored copy) or
`'reads-and-refresh'` (a failed `refresh` may be as well, for a reload that keeps what it showed).
The defaults: `'never'` in the Apple Music, Wikidata and Wikipedia modules; `'reads'` in the
identity bridge, which returns the last complete result it stored (30 days by default) flagged
`stale` with its `staleAgeMs`, and in the Ticketmaster client, which answers from a copy no older
than 24 hours (the default and the most it accepts). In every mode the copy is no older than
`ttl.maxStaleMs`, a stored miss never answers, a 401 or 403 from Apple Music or Ticketmaster
never is answered, and the answer is signalled (`onStale`, or `stale: true`). The rule is in
[docs/core.md](docs/core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy).

Default lifetimes are short: no Apple Music default is longer than 24 hours, and the
Ticketmaster client refuses a lifetime above 24 hours for the answers it treats as Event Content
(`ConfigError`). To drop what a Ticketmaster client holds, call its `reset()`: it empties the
client's own memory and its cache (all of a cache the client created, the `ticketmaster:` keys of
one you passed in).

## Terms you accept

The MIT licence covers this code, not the data the APIs return. The library ships no key and no
token; you bring your own and are bound by each provider's terms. Read them yourself: the bullets
below repeat what the linked documents say, they are not legal advice, and nothing here says that
a particular use is permitted.

**Apple Music**
([Apple Developer Program License Agreement](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/),
[Apple Music Identity Guidelines](https://marketing.services.apple/apple-music-identity-guidelines),
[Guidelines for Using Apple Trademarks and Copyrights](https://www.apple.com/legal/intellectual-property/guidelinesfor3rdparties.html))

- The developer token is signed with a key of your own Apple Developer Program membership. Never
  commit or share the `.p8` key or a token; section 2.8 of the agreement forbids sharing access
  mechanisms with third parties.
- Section 3.3.6(D): "You agree not to call the MusicKit APIs or use MusicKit JS (or otherwise
  attempt to gain information through the MusicKit APIs or MusicKit JS) for purposes unrelated to
  facilitating access to Your end users' Apple Music subscriptions." The same section rules out
  requiring payment for or indirectly monetising access to Apple Music, and downloading,
  uploading or modifying MusicKit content, and it requires following the Apple Music Identity
  Guidelines.
- Also 3.3.6(D): "album art and music-related text from the MusicKit API may not be used
  separately from music playback or managing playlists". The App Review Guidelines (5.2.5,
  4.5.2) ask for a link to the item on Apple Music beside a preview.
- Section 2.8 allows access to Apple Services "only through the mechanisms provided by Apple for
  such access and only for use on Apple-branded products"; section 2.6 rules out harvesting data.
  Read both before you build for another platform or store what you read.
- A token's `exp` is at most 15 777 000 seconds after its `iat`. Apple documents no rate limit;
  an HTTP 429 is the only signal.

**Wikimedia: Wikidata and Wikipedia**
([User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
[API rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits),
[robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy))

- A User-Agent with your client's name, version and a contact (URL or e-mail address) is
  required. Requests without one, or with a generic one, fail with HTTP 403. Never copy a
  browser's User-Agent.
- The published limits for unauthenticated requests: 200 requests a minute with a compliant
  User-Agent (10 without), one Action API request at a time, three REST requests at a time, fewer
  than 5 requests a second. The rate limits page calls them new in 2026 and subject to
  experimentation and change. High-volume and commercial users are referred to Wikimedia
  Enterprise.
- Wikidata and pageview data are CC0. Wikipedia text is CC BY-SA 4.0: a re-user shows a link to
  the article and a licence notice and indicates modification, and a shortened extract is a
  modification ([docs/wikipedia.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/wikipedia.md#attribution)).

**MusicBrainz** ([API](https://musicbrainz.org/doc/MusicBrainz_API),
[rate limiting](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting),
[supporter plans](https://metabrainz.org/supporters/account-type))

- "All users of the API must ensure that each of their client applications never make more than
  ONE call per second", with a User-Agent that names the application, its version and a contact.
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
- No application that "replicates or attempts to replace the unique essential user experience of
  Ticketmaster.com or the Ticketmaster apps", and not "a generic image hosting service".
- Ticketmaster may "rate limit or block applications that make a large number of calls to the
  API that are not primarily in response to direct user actions." The default quota is 5 000
  calls a day.
- An application must disclose its data practices in a privacy policy.

## Development

```sh
npm install
npm run check   # lint, format check, type check, tests, build, declaration check
```

Tests never touch the network. See [CONTRIBUTING.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/CONTRIBUTING.md) and
[SECURITY.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/SECURITY.md).

## Licence and trademarks

[MIT](https://github.com/scorpio-99/music-api-toolkit/blob/main/LICENSE). The licence covers the code of this library, not the data returned by the APIs it
calls.

Apple and Apple Music are trademarks of Apple Inc., registered in the U.S. and other countries.
Ticketmaster, Wikipedia, Wikidata and MusicBrainz are trademarks of their respective owners. This
project is not affiliated with, endorsed or sponsored by any of them.
