# music-api-toolkit

Apple Music catalog, artist identity and concerts in one fetch-based TypeScript toolkit.

A typed Apple Music API client for Node.js, React Native/Expo and the browser that needs only a
developer token: no user login, no MusicKit JS. It maps an Apple Music artist id to its Wikidata
entity, MusicBrainz id (MBID) and Wikipedia article by id, never by name matching, and reads
Wikipedia biographies and pageview popularity for that article. With the MusicBrainz id it finds the
artist's Ticketmaster attraction and lists the concerts.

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
import { artworkUrl, createAppleMusicClient } from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({
  token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN',
  storefront: 'gb',
});

const results = await appleMusic.search('example artist', { types: ['artists'], limit: 5 });
for (const artist of results.artists.data) {
  console.log(artist.id, artist.attributes.name, artworkUrl(artist.attributes.artwork, 300));
}
```

The developer token is a JWT you sign with the private key of your own Apple Developer Program
membership. `signDeveloperToken` does that with WebCrypto;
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
showing one artist's biography, popularity figure or tour under another artist's picture. Every
lookup in this library therefore starts from an identifier: the Apple Music artist id leads to one
Wikidata item, that item names its Wikipedia articles and its MusicBrainz id, and the MusicBrainz
id selects the Ticketmaster attraction. Where a provider offers no identifier and a name has to be
used, the match is opt-in or guarded, and the result says how it was reached (`matchedBy`).

## Runtime support

- Node.js 20 or later, React Native / Expo, and browsers. The library uses the platform `fetch`;
  every client also accepts a `fetch` of your own.
- No Node-only and no DOM-only API is used at run time, and the type declarations need no
  platform types: they compile with `lib: ["ES2022"]` alone, with the DOM lib and with
  `@types/node`, without `skipLibCheck`.
- `signDeveloperToken` needs WebCrypto (`crypto.subtle`): Node 20+, Deno, Bun, edge runtimes and
  browsers in a secure context. React Native has none, and a private key must not ship inside an
  app anyway: sign on a server or at build time.
- A browser does not let a page set `User-Agent`. Wikimedia requests therefore also carry
  `Api-User-Agent`; MusicBrainz sees the browser's own string there and may treat the client as
  anonymous.

## Rate limits and caching

Each client enforces its provider's limits itself, per client instance. Create one client per
provider and process and share it.

| Provider     | What the library enforces by default                                                                                                                                                                                                                                                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wikimedia    | A compliant User-Agent (required, validated). Action API: 1 request at a time across all hosts. REST: 3. Pageviews: 1. At most 4 requests a second and 180 a minute across all of them, 250 ms apart within a lane. 429/503 (`RateLimitError`): every lane pauses for `Retry-After`, else 5 s, doubling; never longer than 5 minutes for one answer. |
| MusicBrainz  | A compliant User-Agent (required, validated). One request at a time, 1 100 ms apart; an interval under 1 000 ms is refused. After a declined request every call waits out `Retry-After`; a pause longer than `maxCooldownWaitMs` (10 s) rejects calls unsent.                                                                                        |
| Apple Music  | 6 concurrent requests. Up to 3 attempts on 429 and 5xx with back-off; a `Retry-After` above the 10 s cap is not retried, the `RateLimitError` surfaces. A 401 asks `getToken` for a new token once. Apple documents no rate limit.                                                                                                                   |
| Ticketmaster | 2 requests a second, 500 ms apart. A per-second 429 pauses and re-sends; a spent day quota refuses every call until the reset without sending (`TicketmasterQuotaError`). Deep paging stops at item 1 000.                                                                                                                                           |

Caching follows one rule in every module that caches:

- no `cache` option: the client creates an in-memory cache of its own (`createMemoryCache()`:
  500 entries, the least recently used goes first);
- `cache: false`: nothing is stored; concurrent identical calls still share one request;
- `cache: yourCache`: any object that implements the three-method `Cache` interface, for example
  an adapter over your app's persistent store. [docs/core.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/core.md#the-cache-contract) has
  the contract and a complete adapter.

A thrown error is never cached. A definitive miss (`null`) is cached, and a stored miss never
answers a failure. TTL overrides are one `ttl` object per client whose fields end in `Ms`.

`refresh: true` on a read means the same in every module: go to the network, and if that fails,
the failure surfaces. Without `refresh`, a failed read rejects in the Apple Music, Wikidata and
Wikipedia modules. Two modules may answer it from an older copy instead: the identity bridge
returns the last complete result it stored, at most `ttl.maxStaleMs` old (30 days by default),
and flags it `stale` with its `staleAgeMs`; the Ticketmaster client answers from a copy no older
than `staleIfErrorMs` (24 hours by default and at most) and reports it through `onStale`.

Default lifetimes are conservative: no Apple Music default is longer than 24 hours, and the
Ticketmaster client refuses a lifetime above 24 hours for event data (`ConfigError`).

## Terms you accept

The MIT licence covers this code, not the data the APIs return. Read each provider's terms
yourself; the bullets below are a summary, not legal advice.

**Apple Music**
([Apple Developer Program License Agreement](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/),
[Apple Music Identity Guidelines](https://marketing.services.apple/apple-music-identity-guidelines))

- You need your own Apple Developer Program membership and key. Never commit or share the `.p8`
  key or a token.
- The agreement (3.3.6(D)) forbids calling the MusicKit APIs "for purposes unrelated to
  facilitating access to Your end users' Apple Music subscriptions", and requiring payment for or
  indirectly monetising access to Apple Music.
- Album art and music-related text may not be used separately from music playback or managing
  playlists; a preview needs a link to the item on Apple Music.
- Section 2.8 allows access to Apple Services "only through the mechanisms provided by Apple" and
  "only for use on Apple-branded products". Read it before you build for another platform.

**Wikimedia: Wikidata and Wikipedia**
([User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
[API rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits),
[robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy))

- Send a User-Agent with your client's name, version and a contact (URL or e-mail address). A
  missing or generic one is answered with HTTP 403.
- Stay within the limits for clients without an agreement; high-volume or commercial users are
  referred to Wikimedia Enterprise.
- Wikidata and pageview data are CC0. Wikipedia text is CC BY-SA 4.0: whoever shows it links the
  article, names the licence and says that the text was changed
  ([docs/wikipedia.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/docs/wikipedia.md#your-attribution-duty)).

**MusicBrainz** ([API](https://musicbrainz.org/doc/MusicBrainz_API),
[rate limiting](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting),
[supporter plans](https://metabrainz.org/supporters/account-type))

- Never more than one call a second per client application, with a User-Agent that names the
  application and a contact.
- Non-commercial use of the web service is free; commercial users are asked to contact MetaBrainz
  or choose a supporter plan first.
- The library reads only core data (artist ids, URL relations), which is CC0.

**Ticketmaster** ([API Terms of Use](https://developer.ticketmaster.com/support/terms-of-use/))

- Register your own API key; the licence is "non-sublicenseable, non-transferable".
- Cache or store Event Content only "for reasonable periods in order to provide the service you
  are providing", and remove it within 24 hours when its owner asks.
- Do not build an application that "replicates or attempts to replace the unique essential user
  experience of Ticketmaster.com or the Ticketmaster apps". Keep the event `url` and link out for
  the purchase.
- Calls should be primarily in response to direct user actions. The default quota is 5 000 calls
  a day.

## Development

```sh
npm install
npm run check   # lint, type check, tests, build
```

Tests never touch the network. See [CONTRIBUTING.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/CONTRIBUTING.md) and
[SECURITY.md](https://github.com/scorpio-99/music-api-toolkit/blob/main/SECURITY.md).

## Licence and trademarks

[MIT](LICENSE). The licence covers the code of this library, not the data returned by the APIs it
calls.

Apple and Apple Music are trademarks of Apple Inc., registered in the U.S. and other countries.
Ticketmaster, Wikipedia, Wikidata and MusicBrainz are trademarks of their respective owners. This
project is not affiliated with, endorsed or sponsored by any of them.
