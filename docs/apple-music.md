# apple-music

```ts
import { createAppleMusicClient } from 'music-api-toolkit/apple-music';
```

A typed client for the Apple Music **catalog**, authorised by a developer token alone: search,
charts, artists, albums, songs, playlists, music videos, genres, storefronts and previews. It
works in Node.js, React Native/Expo and the browser, because it needs only `fetch`. The factory
returns an `AppleMusicClient`.

What it is not: there is no Music User Token, so no library, no playlists of a user, no
recommendations and no playback. It is not MusicKit and does not load MusicKit JS.

## Usage

```ts
import { appleMusicArtworkUrl, createAppleMusicClient } from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({
  token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN',
  storefront: 'gb',
  language: 'en-GB',
});

const results = await appleMusic.search('example artist', { types: ['artists'], limit: 5 });
const first = results.artists.data[0];
if (first !== undefined) {
  const artist = await appleMusic.getArtist(first.id, { views: ['top-songs', 'full-albums'] });
  console.log(artist?.attributes.name, appleMusicArtworkUrl(artist?.attributes.artwork, 600));
  // Entries nested inside `views` are unchecked (`AppleMusicNested`): read them defensively.
  for (const song of artist?.views?.['top-songs']?.data ?? []) {
    console.log(song.attributes?.name, song.attributes?.url);
  }
}
```

Failures throw; `null` and an empty list are answers, never a swallowed error.

## Getting a developer token

The Apple Music API authorises every request with a developer token: a JSON Web Token signed with
ES256 by a private key of your Apple Developer account. The library ships none.

### Where the key comes from

You bring your own Apple Developer Program membership.
Apple's developer documentation is the authority on the steps; at the time of writing they were,
in the developer account under "Certificates, Identifiers & Profiles":

1. register a Media ID (Identifiers);
2. create a key with the Media Services (MusicKit) capability and assign the Media ID (Keys);
3. download the key file `AuthKey_<KeyID>.p8`.

You then hold three values: the **Team ID**, the **Key ID** (10 characters each; the signer rejects
any other length) and the **`.p8` file**.

### Signing

```ts
import { readFile } from 'node:fs/promises';
import { decodeAppleMusicDeveloperToken, signAppleMusicDeveloperToken } from 'music-api-toolkit/apple-music';

const token = await signAppleMusicDeveloperToken({
  teamId: 'TEAM123456', // yours: 10 characters
  keyId: 'KEY1234567', // yours: 10 characters
  privateKeyPem: await readFile('/path/outside/the/repo/AuthKey_YOURKEYID.p8', 'utf8'),
  expiresInSeconds: 60 * 60 * 24 * 30, // 30 days
});

console.log(decodeAppleMusicDeveloperToken(token)?.expiresAt);
```

`signAppleMusicDeveloperToken(options)` resolves with the token string; `options` is an
`AppleMusicDeveloperTokenOptions`:

| Option             | Default                    | Meaning                                                                                               |
| ------------------ | -------------------------- | ----------------------------------------------------------------------------------------------------- |
| `teamId`           | required                   | The Team ID; becomes `iss`. 10 characters, no whitespace.                                             |
| `keyId`            | required                   | The Key ID; becomes the header's `kid`. 10 characters, no whitespace.                                 |
| `privateKeyPem`    | required                   | The contents of the `.p8` file (PKCS#8 PEM).                                                          |
| `expiresInSeconds` | required                   | Lifetime from `issuedAt`: an integer from 1 to `APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS` (15 777 000). |
| `origin`           | none                       | Restricts the token to web origins: the `origin` claim, always emitted as an array.                   |
| `issuedAt`         | now                        | `iat` in Unix seconds: a non-negative integer.                                                        |
| `subtle`           | `globalThis.crypto.subtle` | A WebCrypto implementation (`AppleMusicSubtleCrypto`: `importKey` and `sign`).                        |

It rejects with `RangeError` for a lifetime or `issuedAt` out of range, with `TypeError` for a
malformed `teamId`, `keyId` (empty, with whitespace, or not 10 characters long), `origin` or key,
and with `ConfigError` (from `music-api-toolkit/core`) where WebCrypto is missing. Every message
starts with `apple-music: `; none quotes the key or an id. `examples/sign-apple-music-token.mjs` is the
same thing as a command.

### Lifetime

Per Apple's documentation a lifetime (`exp − iat`) may be at most 15 777 000 seconds, about six
months; a token signed for longer is answered with 401. `expiresInSeconds` is required so that nobody gets a
six-month token without asking for one. A developer token is a bearer secret: anyone who holds it
can call the API as you until it expires. Prefer days or weeks, and renew.

### Sign on a server or at build time

- **React Native has no `crypto.subtle`.** `signAppleMusicDeveloperToken` rejects with `ConfigError` there.
- **A browser has it, but a key in a browser is a published key.** The same holds for a key
  bundled into a mobile app.
- The private key belongs on a server or in a build step. Never commit it, and never commit a
  token.

The pattern: an endpoint of yours returns a token, and the client's `getToken` calls it.

```ts
import { createAppleMusicClient } from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({
  getToken: async ({ reason }) => {
    const response = await fetch(`https://your-server.example/apple-music-token?reason=${reason}`);
    if (!response.ok) throw new Error(`token endpoint answered ${response.status}`);
    return (await response.text()).trim();
  },
  onUnauthorized: ({ renewed }) => console.warn('Apple Music rejected the token; renewed:', renewed),
  tokenTimeoutMs: 5_000,
});
```

`getToken` receives an `AppleMusicTokenRequest` (`{ reason, rejectedToken? }`) and returns the
token or a promise of it. It is called when no token is held (`reason: 'initial'`), when the held
one comes within `tokenRefreshMarginMs` of its `exp` (`'expiring'`), and once per 401
(`'unauthorized'`, with `rejectedToken`). It is never called per request:

- Concurrent requests join one call.
- The `'expiring'` ask is paced: while the held token stays inside the margin (a device clock
  running fast, an endpoint that vends its stored copy or a short lifetime), it is repeated at
  most once per 60 seconds, and the requests in between go out with the held token. A 401 is not
  paced; it starts a renewal at once.
- A call that does not settle within `tokenTimeoutMs` (default: `timeoutMs`) counts as failed. The
  call runs before the request takes a place in the queue, so a supplier that hangs holds up only
  the requests waiting for it.
- A failed `'initial'` ask rejects the waiting requests: with the supplier's own error, with
  `TimeoutError` at the deadline, with `TypeError` for an answer that is not a non-empty string.
  The next request asks again. A failed `'expiring'` ask is logged and the held token is used; if
  that one has run out, Apple's 401 starts a renewal.
- For `'unauthorized'` your endpoint must sign a **new** token: handing back a stored copy of the
  same one changes nothing, and the client then lets the 401 surface. So does a supplier that
  fails at that point.
- A supplier that throws or rejects never becomes an unhandled rejection.

Who decides that the held token is still the one to use is `tokenFreshness`:

| `tokenFreshness`     | The supplier is asked                                                                                                                              | Use it when                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'expiry'` (default) | when no token is held, inside `tokenRefreshMarginMs` of the token's `exp`, after a 401                                                             | `getToken` signs a token on demand, or fetches one that is only ever replaced near its `exp`. The token's own `exp` is then the whole truth.                                                        |
| `'supplier'`         | as above, and again whatever `exp` says (`reason: 'recheck'`), at most once per 60 seconds, one call shared by the requests waiting at that moment | `getToken` hands out a token it does not sign: a server endpoint, a remote configuration, a store another part of the app renews. Such a source can rotate or revoke a token long before its `exp`. |

Under `'supplier'` the held token is used without a call between two asks, a failed ask keeps the
held token (and is logged), and a 401 still starts a renewal at once. The supplier is on the path
of a request once a minute, so it should answer from its own memory, not sign or fetch on every
call. With a static `token` the option is a `ConfigError`.

`onUnauthorized` receives an `AppleMusicUnauthorizedEvent`, `{ rejectedToken, path, renewed }`;
`path` is the path of the rejected request, without its query. It may return a promise; its outcome
is not waited for and cannot fail the request (a throw is logged at `warn`, a rejection is
dropped). With a static `token` there is no renewal: a 401 throws, and `onUnauthorized` is told
(`renewed: false`).

### PEM pitfalls

- Pass the file's contents as they are. LF and CRLF line endings are both fine.
- A secret store or an environment variable often hands the file over with its line breaks
  spelled as the two characters `\n`. That form is accepted.
- Keep the `-----BEGIN PRIVATE KEY-----` and `-----END PRIVATE KEY-----` lines.
- The key must be the PKCS#8 file as downloaded. A key converted to SEC1
  (`-----BEGIN EC PRIVATE KEY-----`) is refused with `TypeError`: WebCrypto cannot import it.
- The error messages never quote the key.

### When Apple answers 401

Causes worth checking; the list is this library's troubleshooting aid, not a statement by Apple:

- The token has expired (`decodeAppleMusicDeveloperToken(token)?.expiresAt`).
- `exp − iat` is above the maximum.
- `iat` lies in Apple's future: the signing machine's clock is ahead. Back-date with `issuedAt`.
- The Team ID or Key ID is wrong, or belongs to another key.
- The key was revoked, or does not have the Media Services capability.
- The signature is DER-encoded instead of the raw 64-byte JOSE form. `signAppleMusicDeveloperToken`
  produces the right form; this is the usual cause with tokens signed by other tools.
- The token carries an `origin` claim that does not match the page's origin.
- The token was truncated, quoted or wrapped in whitespace on its way to the client.

A feature that needs a Music User Token is not a token problem: with a developer token it answers
400 or is silently ignored.

`decodeAppleMusicDeveloperToken(token)` reads the header and payload without verifying the
signature and returns an `AppleMusicDeveloperTokenClaims`,
`{ teamId?, keyId?, algorithm?, issuedAt?, expiresAt?, origin? }` (a claim the token lacks is
absent), or `null` for a string that is not a JWT. It runs everywhere, React Native included. It is
for reading `expiresAt`, never proof that a token is genuine.

## Configuration

`createAppleMusicClient(config)` returns an `AppleMusicClient`; the configuration type is
`AppleMusicClientConfig`. Exactly one of `token` and `getToken` is required. `FetchLike`, `Cache`
and `Logger` are types of `music-api-toolkit/core` (see [core](core.md)).

| Option                 | Default                         | Meaning                                                                                                                                                                                                                                                              |
| ---------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`                | —                               | A static developer token.                                                                                                                                                                                                                                            |
| `getToken`             | —                               | `(request: AppleMusicTokenRequest) => string \| Promise<string>`: supplies the token; see above.                                                                                                                                                                     |
| `onUnauthorized`       | none                            | Told about a 401 (`AppleMusicUnauthorizedEvent`), once per rejected token, after the renewal was tried. An observer, not a renewal mechanism.                                                                                                                        |
| `storefront`           | `'us'`                          | Default storefront: two lower-case letters.                                                                                                                                                                                                                          |
| `language`             | none                            | Default `l=` language tag (`'en-GB'`). None means the storefront's own default language.                                                                                                                                                                             |
| `fetch`                | platform `fetch`                | Any `FetchLike`.                                                                                                                                                                                                                                                     |
| `cache`                | own in-memory cache             | A `Cache`, or `false` to store nothing (requests in flight are still shared).                                                                                                                                                                                        |
| `logger`               | silent                          | A `Logger` (`{ debug, warn }`). A logger that throws or rejects never fails a request; a developer token inside a line is replaced with `[redacted]`.                                                                                                                |
| `ttl`                  | `APPLE_MUSIC_DEFAULT_TTL`       | `Partial<AppleMusicTtlConfig>`: lifetimes per resource family, every field ending in `Ms`; 0 stores nothing. See [Caching](#caching).                                                                                                                                |
| `staleOnError`         | `'never'`                       | `'never' \| 'reads' \| 'reads-and-refresh'` (`StaleOnError`, from `music-api-toolkit/core`): whether a read whose request failed may be answered from an older stored copy. See [Reliability](#reliability).                                                         |
| `onStale`              | none                            | `(event: StaleAnswerEvent) => unknown`, called every time a read is answered from an older copy because its request failed. What it throws or rejects with is dropped.                                                                                               |
| `concurrency`          | `6`                             | Concurrent requests of this client: an integer of at least 1.                                                                                                                                                                                                        |
| `timeoutMs`            | `15000`                         | Per attempt, body read included. Greater than 0.                                                                                                                                                                                                                     |
| `tokenTimeoutMs`       | `timeoutMs`                     | The deadline of one `getToken` call. Greater than 0.                                                                                                                                                                                                                 |
| `retry`                | `APPLE_MUSIC_DEFAULT_RETRY`     | `Partial<AppleMusicRetryPolicy>`: `attempts` 3 (the first send included; 1 never repeats), `retryStatuses` 429/500/502/503/504, `baseDelayMs` 500, `maxDelayMs` 10 000, `onLongRetryAfter` `'fail'` (or `'clamp'`, see [Reliability](#reliability)), `jitterMs` 500. |
| `tokenRefreshMarginMs` | `300000`                        | `getToken` is asked again once the held token's `exp` is closer than this many milliseconds. At least 0.                                                                                                                                                             |
| `tokenFreshness`       | `'expiry'`                      | `'expiry' \| 'supplier'`: who decides that the held token is still the one to use; see [Sign on a server or at build time](#sign-on-a-server-or-at-build-time). Only with `getToken`.                                                                                |
| `baseUrl`              | `'https://api.music.apple.com'` | For tests and proxies.                                                                                                                                                                                                                                               |

An invalid configuration throws `ConfigError` (from `music-api-toolkit/core`) synchronously: no
configuration object, both or neither of `token` and `getToken`, an empty `token`, a `getToken` or
`onUnauthorized` that is not a function, a malformed storefront or language tag, a `concurrency`
below 1, a `timeoutMs` or `tokenTimeoutMs` of 0, a negative `tokenRefreshMarginMs`, a negative
`ttl` field, a `retry` value out of range or an unknown `retry.onLongRetryAfter`, a `staleOnError`
or `tokenFreshness` that is not one of its values (or `tokenFreshness` beside a static `token`),
an `onStale` that is not a function, an empty `baseUrl`, and an unknown option at the top
level or inside `ttl` or `retry` (a misspelt name would otherwise leave its default in force
silently). An invalid argument of a method call is a
`TypeError` or `RangeError` instead. Two clients share nothing; create one per token.

Options every method accepts (`AppleMusicReadOptions`; the two storefront routes take them without
`storefront`):

| Option       | Default      | Meaning                                                                                                                                                                                                                                             |
| ------------ | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storefront` | the client's | Overrides the storefront for this call.                                                                                                                                                                                                             |
| `language`   | the client's | Overrides the language; `null` sends no `l=` at all.                                                                                                                                                                                                |
| `priority`   | `'normal'`   | `'high'`, `'normal'` or `'low'` (`AppleMusicRequestPriority`): the queue lane. A background crawl never waits ahead of what a user is looking at. Any other value throws `TypeError` on a call that reaches the transport.                          |
| `refresh`    | `false`      | Skips the stored answer, fetches, and overwrites it on success. A failed refresh throws and leaves the stored answer in place (with `staleOnError: 'reads-and-refresh'` it resolves with that answer instead).                                      |
| `cache`      | —            | `false`: this call neither reads nor writes the cache and shares no request in flight. `{ ttlMs }`: this call's own lifetime, for a hit and for a remembered miss alike; a finite number of at least 0 (0: fetched, not stored), else `RangeError`. |

Concurrent calls for the same answer share one request, whatever their priorities: a call that
outranks a request still waiting in the queue joins it and moves it up to its own place in the
queue. While a `refresh` of an answer that is still inside its lifetime is under way, a call
without `refresh` is answered from the stored copy instead of waiting.

## Storefront and language

The catalog is per storefront: availability, charts, the genre set and the default language
differ. Both `storefront` and `language` are client defaults that each call can override, and
both are part of every cache key.

```ts
import { createAppleMusicClient } from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({ token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN' });

// Validate a user's region before adopting it: an unknown storefront answers 404 on everything.
const storefront = await appleMusic.getStorefront('de');
const supported = storefront?.attributes.supportedLanguageTags ?? [];
const language = supported.includes('en-GB') ? 'en-GB' : undefined;

const charts = await appleMusic.getCharts({ types: ['songs'], storefront: 'de', language, limit: 10 });
console.log(charts.songs[0]?.data.map((song) => song.attributes.name));
```

The trap: a language tag the storefront does not support is silently **ignored** by the API. There
is no error; the storefront's default language comes back. Check `supportedLanguageTags`.

The supported list is short and differs per storefront, which makes "English everywhere" a
per-storefront choice. Observed against the live API, not stated in Apple's documentation:

- The European storefronts (`de`, `fr`, `it`, `es`, …) accept their own language plus `en-GB`.
  `en-US` is ignored there and the text comes back in the storefront's language.
- `us` and `jp` do not accept `en-GB` and fall back to their default, which was English in both
  when observed.
- The one tag that yields English in all of these is therefore `en-GB`, not `en-US`.

The language changes text only (names, genre names, editorial notes): availability and charts
follow the storefront. A storefront is validated as two lower-case letters and a language as a
tag like `en-GB` before any request; a malformed one throws `TypeError` on a call.

## Methods

Ids may be passed as strings or numbers (`AppleMusicId`), except playlist ids, which are strings;
results always carry strings. **The 404 rule:** a single-resource method (`getArtist`, `getAlbum`, `getSong`, `getPlaylist`,
`getMusicVideo`, the two preview methods) resolves `null` for an id the storefront does not carry;
it does not throw `NotFoundError`. A list hanging on such an id (`getArtistView`,
`getArtistAlbums`, `getArtistMusicVideos`, `getAlbumTracks`, `getPlaylistTracks`) resolves empty
with `missing: true`. A multi-id method leaves out an id Apple does not return; a 404 of a
multi-id route itself, and of `request()`, throws.

Two levels of promise hold for the results. An entry at the **top level** of a method's result is
checked: it has `attributes.name`, and its `type` is set (the wire leaves it out in places);
malformed entries are dropped. An entry **nested** inside such a resource (a view bucket of
`getArtist(id, { views })`, a `tracks` relationship) is passed through as Apple sent it and typed
`AppleMusicNested<…>`: `type` and `attributes` are optional and every attribute may be missing.
Read those defensively, or use the route that returns the same entries checked: `getArtistView`,
`getAlbumTracks`, `getPlaylistTracks`.

| Method                               | Endpoint                                            | Returns                                        | Default TTL              |
| ------------------------------------ | --------------------------------------------------- | ---------------------------------------------- | ------------------------ |
| `search(term, options?)`             | `/search`                                           | `AppleMusicSearchResults`                      | 60 s                     |
| `searchSuggestions(term, options?)`  | `/search/suggestions`                               | `AppleMusicSearchSuggestion[]`                 | 60 s                     |
| `getCharts(options)`                 | `/charts`                                           | `AppleMusicChartResults`                       | 30 min                   |
| `getArtist(id, options?)`            | `/artists/{id}`                                     | `AppleMusicArtistResource \| null`             | 6 h; 30 min with `views` |
| `getArtists(ids, options?)`          | `/artists?ids=`                                     | `AppleMusicArtistResource[]`                   | 6 h                      |
| `getArtistView(id, view, options?)`  | `/artists/{id}/view/{view}`                         | `AppleMusicPage<AppleMusicArtistViewItem<V>>`  | 3 h                      |
| `getArtistAlbums(id, options?)`      | `/artists/{id}/albums`                              | `AppleMusicPage<AppleMusicAlbumResource>`      | 3 h                      |
| `getArtistMusicVideos(id, options?)` | `/artists/{id}/music-videos`                        | `AppleMusicPage<AppleMusicMusicVideoResource>` | 3 h                      |
| `getAlbum(id, options?)`             | `/albums/{id}`                                      | `AppleMusicAlbumResource \| null`              | 6 h                      |
| `getAlbums(ids, options?)`           | `/albums?ids=`                                      | `AppleMusicAlbumResource[]`                    | 6 h                      |
| `getAlbumTracks(id, options?)`       | `/albums/{id}` with `tracks`, then `tracks.next`    | `AppleMusicTrackList`                          | 6 h                      |
| `getSong(id, options?)`              | `/songs/{id}`                                       | `AppleMusicSongResource \| null`               | 24 h                     |
| `getSongs(ids, options?)`            | `/songs?ids=`                                       | `AppleMusicSongResource[]`                     | 24 h                     |
| `getPlaylist(id, options?)`          | `/playlists/{id}`                                   | `AppleMusicPlaylistResource \| null`           | 6 h                      |
| `getPlaylists(ids, options?)`        | `/playlists?ids=`                                   | `AppleMusicPlaylistResource[]`                 | 6 h                      |
| `getPlaylistTracks(id, options?)`    | `/playlists/{id}` with `tracks`, then `tracks.next` | `AppleMusicTrackList`                          | 6 h                      |
| `getMusicVideo(id, options?)`        | `/music-videos/{id}`                                | `AppleMusicMusicVideoResource \| null`         | 24 h                     |
| `getMusicVideos(ids, options?)`      | `/music-videos?ids=`                                | `AppleMusicMusicVideoResource[]`               | 24 h                     |
| `getGenres(options?)`                | `/genres`                                           | `AppleMusicGenreResource[]`                    | 24 h                     |
| `getStorefront(id?, options?)`       | `/v1/storefronts/{id}`                              | `AppleMusicStorefrontResource \| null`         | 24 h                     |
| `listStorefronts(options?)`          | `/v1/storefronts`                                   | `AppleMusicStorefrontResource[]`               | 24 h                     |
| `getSongPreview(id, options?)`       | `/songs/{id}`                                       | `AppleMusicPreview \| null`                    | 24 h                     |
| `getMusicVideoPreview(id, options?)` | `/music-videos/{id}`                                | `AppleMusicPreview \| null`                    | 24 h                     |
| `request<T>(path, options?)`         | any GET                                             | the parsed document                            | not cached               |

Endpoints are relative to `/v1/catalog/{storefront}` except the two storefront routes, which
depend on the language but on no storefront (their options take no `storefront`; the `id` of
`getStorefront` defaults to the client's storefront). Playlist ids are strings of the form `pl.…`.

The options type of each method: `AppleMusicSearchOptions` (`search`),
`AppleMusicSuggestionsOptions` (`searchSuggestions`), `AppleMusicChartsOptions` (`getCharts`),
`AppleMusicArtistOptions` (`getArtist`), `AppleMusicArtistBatchOptions` (`getArtists`),
`AppleMusicReadOptions & AppleMusicCollectOptions` (`getArtistView`),
`AppleMusicArtistRelationshipOptions` (`getArtistAlbums`, `getArtistMusicVideos`),
`AppleMusicAlbumOptions`, `AppleMusicSongOptions`, `AppleMusicPlaylistOptions` and
`AppleMusicMusicVideoOptions` (the single-resource methods, and joined with
`AppleMusicBatchOptions` on their multi-id forms), `AppleMusicTracksOptions` (`getAlbumTracks`,
`getPlaylistTracks`), `AppleMusicRawRequestOptions` (`request`) and `AppleMusicReadOptions` (the
rest). Each extends `AppleMusicReadOptions`.

### Search

- `search` matches whole tokens and carries no prominence signal: a prefix ranks literal
  namesakes above the prominent artist, and a partial word finds no title. Options: `types`
  (`AppleMusicSearchType`; default: all five of `artists`, `albums`, `songs`, `playlists`,
  `music-videos`), `limit`, `offset`. The result is an `AppleMusicSearchResults`: one
  `AppleMusicPage` per type, music videos under `musicVideos`. Album hits match album titles only and mix in singles. Apple's default `limit` is 5.
- `searchSuggestions` is the ranking a type-ahead wants, partial words included. Options: `kinds`
  (default `['terms', 'topResults']`), `types`, `limit` (1 to 10; above 10 the client throws
  `RangeError` before the API answers 400 with code 40005). `['topResults']` alone suppresses
  term completions. A suggestion is `{ kind: 'terms', searchTerm, displayTerm }` or
  `{ kind: 'topResults', content }`; `content` is the full catalog resource
  (`AppleMusicCatalogResource`), without `relationships`.
- An empty term answers the empty shape (`[]` for suggestions) without a request.
- Search answers are kept out of durable storage (`persist: false` towards the `Cache`): typed
  terms would only churn a persistent store.
- A type that was not requested or had no hits is `{ data: [] }`.

### Charts

`getCharts({ types, genre?, chart?, with?, limit?, offset? })`.

- `types` is required and not empty (else `TypeError`): `songs`, `albums`, `music-videos`,
  `playlists` (`AppleMusicChartType`). There is no artist chart. The result
  (`AppleMusicChartResults`) holds a list of `AppleMusicChart` (`{ chart, name?, data, next? }`)
  per type, music videos under `musicVideos`.
- `genre` is a genre **id**, not a name, from `getGenres` of the **same** storefront; see
  [Genres](#genres).
- `chart`: the default is Apple's own, `most-played`: popularity without momentum. Old hits stay
  in the top rows, and a song's `releaseDate` is the only recency signal in the answer. Observed
  against the live API: `daily-global-top` returns the same rows as `most-played`.
- `limit`: rows per chart; Apple's default is 20. Observed against the live API, above what
  Apple's documentation states: song and album charts answer up to 200; a chart narrowed by
  `genre` is stable up to 100 and answers an intermittent 500 at 200.
- `with: ['dailyGlobalTopCharts', 'cityCharts']` adds the "Top 100: country" and "Top 25: city"
  playlist charts under the keys of the same names.
- The requests the API refuses with 400, thrown as `AppleMusicError`: `types=artists`,
  `chart=most-recent`, and a `genre` the storefront does not carry.
- `include` is ignored by this endpoint: for the performers or albums of chart songs, pass their
  ids to `getSongs`. Album charts mix in singles.
- An answer in which every requested type is empty is returned but not stored: a top-N without
  rows is a partial answer, not a state of the chart.

### Genres

`getGenres()` returns the storefront's genre list, the root node "Music" included
(`APPLE_MUSIC_ROOT_GENRE_ID`). An empty list is returned but not stored.

A genre id means the same genre in every storefront; the **set** differs: a storefront adds its
regional genres and lacks others, and `getCharts({ genre })` answers 400 for an id the request's
storefront does not carry. A genre menu with one storefront's names over another storefront's
charts therefore needs both lists:

```ts
import { APPLE_MUSIC_ROOT_GENRE_ID, createAppleMusicClient } from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({ token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN', storefront: 'de' });

// Names from the `us` list, ids only where the chart's storefront carries them as well.
const [named, carried] = await Promise.all([
  appleMusic.getGenres({ storefront: 'us' }),
  appleMusic.getGenres(),
]);
const carriedIds = new Set(carried.map((genre) => genre.id));
const menu = named.filter((genre) => genre.id !== APPLE_MUSIC_ROOT_GENRE_ID && carriedIds.has(genre.id));

const first = menu[0];
if (first !== undefined) {
  const charts = await appleMusic.getCharts({
    types: ['songs'],
    genre: first.id,
    limit: 50,
    priority: 'low',
  });
  console.log(first.attributes.name, charts.songs[0]?.data.length);
}
```

Never pass an id to `getCharts` that came from another storefront's list unfiltered.

### Artists

- `getArtist(id, { views })` returns the artist with the named views in one request. The view
  names are `top-songs`, `similar-artists`, `full-albums`, `singles`, `latest-release`,
  `featured-playlists`, `top-music-videos`, `appears-on-albums`, `compilation-albums`,
  `live-albums` and `featured-albums` (`AppleMusicArtistViewName`; `AppleMusicArtistViewResources`
  maps each name to the resource it lists, `AppleMusicArtistViewItem<V>` picks one). The entries
  inside `views` (`AppleMusicArtistViews`) are nested, hence unchecked; `getArtistView(id, view)` returns one view as its own paged route with checked
  entries.
- `getArtists` has no `views` option on purpose: the multi-id endpoint does not reliably fill the
  views. Views need one `getArtist` per artist.
- `full-albums` and `singles` are editorial: one representative edition per era, not the
  discography. `getArtistAlbums` is the raw relationship: every edition, roughly ten times the
  `full-albums` view. Use it with `sort: '-releaseDate'` for "newest releases", and sort
  client-side as well; use the views for "their albums".
- `sort` is undocumented by Apple but honoured on `albums` and `music-videos`.
- A 404 of `getArtistView`, `getArtistAlbums` or `getArtistMusicVideos` never throws, and the two
  kinds can be told apart. An artist without entries (an ok answer without entries, or a 404 with
  code 40403) answers `{ data: [] }`, remembered like any page. An artist id the storefront does
  not carry (any other 404) answers `{ data: [], missing: true }`, remembered for
  `ttl.notFoundMs` only. `missing` is absent on every other page.

### Songs, albums, playlists, music videos

- `include: ['artists']` on songs is the authoritative performer source: one relationship entry
  per real performer, in credit order. `attributes.artistName` is a flattened credit string; no
  string rule separates a collaboration from a band whose name contains a comma or `&`. An artist
  Apple parks in the track title ("… (feat. X)") has no entry.
- `include: ['albums']` on songs is the reliable song → album bridge. Songs inside artist views
  and charts carry no album relationship; `appleMusicAlbumIdFromSongUrl` reads the id from the page URL.
- The `tracks` of an album or playlist mix songs and music videos in one array, told apart by
  `type`. A music video's preview is a video file: check `isAppleMusicMusicVideoTrack` before handing an
  entry to an audio player.
- `relationships.tracks.data` on an album or playlist holds nested, unchecked entries
  (`AppleMusicNested<AppleMusicTrackResource>`). `getAlbumTracks(id)` and `getPlaylistTracks(id)`
  return the same entries checked (a name, a `type`; an entry without a wire `type` reads as a
  song) as an `AppleMusicTrackList`: `{ data, truncated, next? }`, and
  `{ data: [], truncated: false, missing: true }` for an id the storefront does not carry.
- Both return the list whole: a `next` on the `tracks` relationship is followed, up to `maxPages`
  pages (`AppleMusicTracksOptions`; default `APPLE_MUSIC_DEFAULT_TRACK_PAGES`, 10, the page inside
  the album or playlist answer included; an integer from 1 to `APPLE_MUSIC_MAX_PAGES`, 100, else
  `RangeError` before any request). `truncated` is `true` whenever a `next` was left unfollowed,
  and `next` is then Apple's href for the first page that was not read: the cap cut the list, a
  page came back empty, or the walk refused the `next` (see
  [Batching and paging](#batching-and-paging)). Otherwise `truncated` is `false` and there is no
  `next`.
- Entries are returned as the pages list them: a song a playlist holds twice appears twice.
- `include` on albums is sent exactly as listed: name `tracks` rather than relying on Apple's
  defaults.
- The first page of `getAlbumTracks(id)` shares the cache entry of
  `getAlbum(id, { include: ['tracks'] })`, and that of `getPlaylistTracks(id)` the entry of
  `getPlaylist(id, { include: ['tracks'] })`; every followed page is a cache entry of its own.
- Label, ℗ line and composer of a music video come with `include: ['albums', 'songs']`.

### Previews

`getSongPreview` and `getMusicVideoPreview` return `{ id, type, url, hlsUrl?, appleMusicUrl?, name, artistName, artwork? }`,
or `null` when the item is unknown or has no preview in this storefront. `appleMusicUrl` is the
item's page on Apple Music: Apple's App Review Guidelines ask for a preview to link there (see
[Terms](#terms)). The two methods share the
cache entries of `getSong(id)` and `getMusicVideo(id)`.

### The escape hatch

`request<T>(path, { query, ...options })` sends any GET through the same pipeline (token, queue,
retries, 401 renewal, errors) and resolves with the parsed document untouched.

- `path` is what follows the storefront (`'/albums/123'`), a `next` href exactly as Apple returned
  it, or a route outside the catalog written from the API root (`'/v1/storefronts'`): a path that
  starts with `/v1/` is never appended to the storefront. A `next` href that names another
  storefront than the request's throws `TypeError`. Of an absolute URL only what follows the host
  is used: the request always goes to the client's `baseUrl`.
- `query` (`Record<string, AppleMusicQueryValue>`; a list is joined with commas) is added to what
  the path carries; a name given there wins over the same name in the path. The exception is the
  language: set it through `language`, not through `query.l`, which is used only when neither the
  call nor the client names a language.
- It is not cached unless you pass `cache: { ttlMs }`, and then under an entry of its own: it
  never reads what a typed method stored for the same route (a remembered miss, an empty page
  standing in for a 404), and the typed methods do not read its entries.
- Every non-ok answer throws, a 404 included; `isAppleMusicEmptyRelationship(error)` recognises Apple's
  spelling of an empty relationship (404 with code 40403).

## Batching and paging

The multi-id methods split the ids into requests and return the resources in the caller's order,
without the ids Apple did not return.

| Resource       | Apple's cap per request (`APPLE_MUSIC_ID_CAPS`) | Default chunk (`APPLE_MUSIC_DEFAULT_CHUNK_SIZES`) |
| -------------- | ----------------------------------------------- | ------------------------------------------------- |
| `songs`        | 300                                             | 100                                               |
| `albums`       | 100                                             | 100                                               |
| `music-videos` | 100                                             | 100                                               |
| `artists`      | 50                                              | 50                                                |
| `playlists`    | 50                                              | 50                                                |

The resource names are the `AppleMusicBatchResource` union. Above the cap the API answers 400 with
code 40010. `chunkSize` (`AppleMusicBatchOptions`) overrides the default per call; a
value above the cap throws `RangeError` before any request. Songs sit below their cap on purpose:
with `include`, a 300-song answer is very large. The ids are de-duplicated and sorted before they
are cut into chunks, so the cache entries do not depend on the caller's order. If one chunk fails,
the whole call rejects; the chunks that succeeded stay cached. An entry under an id that was not
asked for is left out.

Paged methods (`getArtistView`, `getArtistAlbums`, `getArtistMusicVideos`) take `limit`, `offset`
(`AppleMusicPageOptions`) and `maxPages` (`AppleMusicCollectOptions`) and resolve with an
`AppleMusicPage`, `{ data, next?, missing? }`. `maxPages` defaults to 1, the first page only: a catalog
anomaly must not turn one call into an unbounded crawl. It is an integer from 1 to
`APPLE_MUSIC_MAX_PAGES` (100).

Following a `next` stops

- at a missing `next` and at an empty page;
- at a `next` that was already followed (a page pointing to itself, a cycle);
- at a `next` that is not a path under `/v1/` of the client's own host: the developer token is
  never sent anywhere else.

The returned page carries the `next` href that was not followed, if any. Entries are returned as
the pages list them, repeats included. Each page is a cache entry of its own. A follow-up request
carries every query parameter of the first one that Apple's `next` does not name itself (`limit`,
`sort`, `include`, `extend`, the language); `offset` always comes from `next`. A `limit`, `offset`
or `maxPages` that is not an integer in range throws `RangeError` before any request.

## Reliability

- **Concurrency.** Apple documents no rate limit; a 429 is the only signal. The client sends at
  most 6 requests at once and orders the queue by `priority`.
- **Retries.** 429, 500, 502, 503 and 504 are retried, up to 3 attempts in total (`retry.attempts`), with
  exponential back-off and jitter. A timeout, a network failure and a 401 are not retried. The
  queue slot is given back during a back-off, and the repeat queues again at the caller's
  priority.
- **No retry above the `Retry-After` cap, by default.** A `Retry-After` up to `retry.maxDelayMs`
  is waited out. A response that asks for a longer pause is not retried
  (`retry.onLongRetryAfter: 'fail'`): a repeat after the capped delay would be one more request
  the server has said it will refuse. The error surfaces at once with its `retryAfterMs`
  (`AppleMusicRateLimitError` for a 429). `onLongRetryAfter: 'clamp'` waits `maxDelayMs` instead
  and repeats while attempts are left, for a caller that would rather spend an attempt than show
  a failure; the last failure still carries the `retryAfterMs` Apple named.
- **401.** Expired or revoked: a pause cannot fix it. The client asks `getToken` once for a
  different token and repeats the request with it, outside the retry budget.
- **404.** On a single resource it is the answer `null`, remembered for 10 minutes
  (`ttl.notFoundMs`): a pre-release id appears later. On a relationship or view route, code 40403
  is an empty page with the route's own lifetime, and any other 404 is an empty page flagged
  `missing: true`, remembered for `ttl.notFoundMs`. On a multi-id route and on `request()` a 404
  throws.
- **Never stale by default.** With `staleOnError: 'never'` a failure always surfaces, with or
  without `refresh`: an outage is not papered over with an old answer the caller cannot tell from
  a fresh one. A failed `refresh` leaves the stored answer in place for later reads inside its
  lifetime.
- **`staleOnError`.** `'reads'` answers a failed read without `refresh` from the stored copy,
  `'reads-and-refresh'` a failed `refresh` too: at most `ttl.maxStaleMs` old (24 hours by
  default), never after a 401 or 403, never from a remembered miss or an empty list, never for a
  call with `cache: false` or a lifetime of 0, and each time reported to `onStale` with the key,
  the copy's age and the failure. The setting is the package-wide one:
  [the `staleOnError` rule](core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy).

## Caching

`APPLE_MUSIC_DEFAULT_TTL` (`AppleMusicTtlConfig`), overridable field by field through `ttl`. Each
value is a number of milliseconds of at least 0:

| Field                  | Default | Covers                                                                                                                             |
| ---------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `searchMs`             | 60 s    | `/search` and `/search/suggestions`                                                                                                |
| `chartsMs`             | 30 min  |                                                                                                                                    |
| `artistMs`             | 6 h     | An artist without views                                                                                                            |
| `artistViewsMs`        | 30 min  | A single artist with views (latest release, top songs)                                                                             |
| `artistRelationshipMs` | 3 h     | An artist's relationship and view pages                                                                                            |
| `albumMs`              | 6 h     | Albums, `getAlbumTracks`                                                                                                           |
| `songMs`               | 24 h    | Songs, `getSongPreview`                                                                                                            |
| `musicVideoMs`         | 24 h    | Music videos, `getMusicVideoPreview`                                                                                               |
| `playlistMs`           | 6 h     | Playlists, `getPlaylistTracks`                                                                                                     |
| `genresMs`             | 24 h    |                                                                                                                                    |
| `storefrontsMs`        | 24 h    |                                                                                                                                    |
| `notFoundMs`           | 10 min  | A remembered miss: a single resource that answered 404, and a relationship or view route that answered a 404 other than code 40403 |
| `maxStaleMs`           | 24 h    | No lifetime: how old a stored copy may be to answer a failed read under `staleOnError`. `0`: never                                 |

```ts
import { createAppleMusicClient } from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({
  token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN',
  ttl: { chartsMs: 10 * 60_000, notFoundMs: 60_000 },
});

// A pull-to-refresh: the network is asked, and a failure throws.
const album = await appleMusic.getAlbum('1000000201', { refresh: true, priority: 'high' });
const tracks = await appleMusic.getPlaylistTracks('pl.example', { cache: { ttlMs: 60_000 } });
console.log(album?.attributes.name, tracks.data.length);
```

No default is above 24 hours: catalog content is not held longer unless you say so; these
lifetimes are the library's own choice, not figures from Apple's terms. A miss is never remembered
for longer than the answer's own lifetime. Not stored are: an error, a chart answer in which every
requested type is empty, an empty genre list and an empty storefront list.

Keys have the shape `apple-music:catalog:v1:<storefront>:<language>:<path>?<query>` for the typed
methods and `apple-music:raw:v1:…` for `request()`, with `-` where a route has no storefront or a
call no language: storefront and language are part of every key. With an injected `Cache`
(`music-api-toolkit/core`), that prefix is what tells this client's entries from others in the
same store. `cache: false` in the configuration stores nothing, and requests in flight are still
shared; `cache: false` on a call bypasses both.

## Helpers

| Helper                                 | Does                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `appleMusicArtworkUrl(artwork, size)`  | Fills an artwork template: `{w}`, `{h}` and, where a template has them, `{c}` and `{f}`. Takes an `AppleMusicArtwork` or the template string. A number is a square; `{ width, height?, format?, crop? }` (`AppleMusicArtworkSize`) names the rest. `undefined` for a missing template. Ask for the size of the slot in device pixels. |
| `flattenAppleMusicSong(song)`          | A checked song (`AppleMusicSongResource`) as one flat record (`AppleMusicSongSummary`): performers from the relationship, album id with URL fallback, a missing duration stays `undefined`.                                                                                                                                           |
| `appleMusicPreviewOf(resource)`        | The first usable preview (`AppleMusicPreviewAsset`) of a song or music video, or `undefined`. Takes a nested entry as well.                                                                                                                                                                                                           |
| `isAppleMusicMusicVideoTrack(track)`   | Whether an entry of a mixed `tracks` array is a music video. Takes a nested entry as well.                                                                                                                                                                                                                                            |
| `appleMusicAlbumIdFromSongUrl(url)`    | The album id inside a song's page URL, or `undefined`.                                                                                                                                                                                                                                                                                |
| `parseAppleMusicReleaseDate(value)`    | `'2026'`, `'2026-03'`, `'2026-03-14'` as `{ year, month?, day? }`, else `null`.                                                                                                                                                                                                                                                       |
| `appleMusicEditorialText(html)`        | Plain text from editorial notes and playlist descriptions, which carry inline HTML; `null` when nothing is left.                                                                                                                                                                                                                      |
| `isAppleMusicError(error)`             | Whether an error is an `AppleMusicError` or an `AppleMusicRateLimitError`.                                                                                                                                                                                                                                                            |
| `isAppleMusicEmptyRelationship(error)` | Whether an error is the 404/40403 "No related resources" answer.                                                                                                                                                                                                                                                                      |
| `APPLE_MUSIC_ROOT_GENRE_ID`            | `'34'`: the root node "Music", which `/genres` lists alongside the real genres.                                                                                                                                                                                                                                                       |

`appleMusicArtworkUrl` details: `format` defaults to `'jpg'` (`'jpg'`, `'png'`, `'webp'`) and `crop` to
`'bb'`, the code Apple's own templates carry in that place (the image fitted into the box,
uncropped); other crop codes are not documented by Apple. Sizes are rounded up to whole pixels and
nothing is clamped to the artwork's native size; a template without placeholders is returned
unchanged. A size below 1 throws `RangeError`, a `crop` that is not letters and digits throws
`TypeError`.

`flattenAppleMusicSong` takes a checked song only. A nested entry (a view bucket, a `tracks`
relationship) has optional `attributes` and does not type-check there: fetch the songs through
`getSongs` or `getArtistView(id, 'top-songs')` first, or through `getAlbumTracks` with the music
videos filtered out (`isAppleMusicMusicVideoTrack`).

```ts
import {
  appleMusicArtworkUrl,
  createAppleMusicClient,
  flattenAppleMusicSong,
  parseAppleMusicReleaseDate,
} from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({ token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN' });

const songs = await appleMusic.getSongs(['1000000101', '1000000102'], { include: ['artists', 'albums'] });
for (const song of songs.map(flattenAppleMusicSong)) {
  const released = parseAppleMusicReleaseDate(song.releaseDate);
  console.log(
    song.name,
    song.artists.map((artist) => artist.name),
    song.albumId,
    released?.year,
    appleMusicArtworkUrl(song.artwork, { width: 300, format: 'webp', crop: 'bb' }),
  );
}
```

Data quirks the types point out:

- A release date is a calendar day, not an instant. `new Date('2026-01-01')` is UTC midnight,
  which west of UTC is still the previous year. Compare the parts.
- `durationInMillis` and `previews` can be absent (pre-release, not yet ingested, not in this
  storefront).
- `isSingle` is unreliable alone: one- and two-track releases are uploaded with `false`.
- `editorialNotes` on artists is sparse: not a usable biography source.
- `extend: ['editorialArtwork']` and `['editorialVideo']` need a Music User Token: with a developer
  token they answer 400 or are silently ignored.

## Errors

`ConfigError`, `HttpError`, `RateLimitError`, `TimeoutError`, `NetworkError` and `ParseError` are
core's classes: import them from `music-api-toolkit/core` (or the package root), not from this
module; see [core](core.md). `AppleMusicError` and `AppleMusicRateLimitError` are this module's.

```ts
import { isAppleMusicError } from 'music-api-toolkit/apple-music';
import { RateLimitError, TimeoutError } from 'music-api-toolkit/core';

function describe(error: unknown): string {
  if (error instanceof RateLimitError) return `throttled, retry after ${error.retryAfterMs ?? '?'} ms`;
  if (isAppleMusicError(error))
    return `Apple answered ${error.status} (${error.code ?? 'no code'}) on ${error.path}`;
  if (error instanceof TimeoutError) return 'no answer in time';
  return 'failed';
}
console.log(describe(new Error('example')));
```

| Error                                        | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                | An invalid configuration, thrown by `createAppleMusicClient`; `signAppleMusicDeveloperToken` where WebCrypto is missing.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `TypeError`, `RangeError`                    | Invalid arguments of a call, before any request: storefront, language tag, id, `priority`, an unknown artist view, empty chart `types`, a path or `next` href (`TypeError`); `chunkSize`, suggestion `limit`, `limit`/`offset` of a paged method, a `maxPages` outside 1 to `APPLE_MUSIC_MAX_PAGES`, a per-call `cache.ttlMs` that is negative or not finite, an artwork size (`RangeError`). A call that returns without a request (an empty search term, an empty id list) skips the checks of the options it never uses. |
| `AppleMusicError`                            | A non-ok catalog response left after the retries, other than a 429. Extends `HttpError`; adds `path`, `storefront`, `title`, `detail`; `code` is Apple's (`40403`, `40010`, `40005`, …).                                                                                                                                                                                                                                                                                                                                    |
| `AppleMusicRateLimitError`                   | A final 429, or a 429 whose `Retry-After` is above `retry.maxDelayMs`. Extends core's `RateLimitError` (`instanceof RateLimitError` holds, `retryAfterMs` is set) and carries the same `path`, `storefront`, `title`, `detail`. It is not an `AppleMusicError`: a class has one parent. `isAppleMusicError(error)` is true for both.                                                                                                                                                                                        |
| `TimeoutError`, `NetworkError`, `ParseError` | No answer in time (also from `getToken` past `tokenTimeoutMs`), a failed connection, an ok answer that is not JSON.                                                                                                                                                                                                                                                                                                                                                                                                         |

Both classes of this module carry `provider: 'apple-music'`. No error carries the token: not in
the message, not in a field; a token quoted in a response body is replaced with `[redacted]`. Messages and log lines carry the
path without its query, so a search term does not reach them; `url` is redacted to origin and
path. `path` on `AppleMusicError` and `AppleMusicRateLimitError` is the path without its query as
well, and `storefront` is empty for the storefront-less routes.

## Known limitations

- `getAlbumTracks` and `getPlaylistTracks` read 10 pages at most by default; a longer list comes
  back with `truncated: true`. Raise `maxPages` (up to `APPLE_MUSIC_MAX_PAGES`, 100), or go on
  from `next` with `request()`.
- `signAppleMusicDeveloperToken` checks `teamId` and `keyId` for their length (10 characters) and
  for whitespace, not for their alphabet and not against your account.
- The limit of 25 on `/search` is not enforced client-side.

## Unverified against the live API

These parts are typed and implemented from Apple's documentation and were not checked against a
live response. They are marked "Per Apple documentation" in the type declarations.

- The `/v1/storefronts` endpoints and the storefront attributes.
- The artist views `appears-on-albums`, `compilation-albums`, `live-albums`, `featured-albums`.
- The maximum `limit` of 25 on `/search`.
- The attributes `isrc` (songs, music videos), `upc`, `isComplete`, `playlistType`, the music
  video `trackNumber`, artwork `bgColor` and `textColor1`–`textColor4`, editorial notes `name` and
  `tagline`, and the artwork of a preview asset.
- The relationship names: songs `genres`, `composers`, `music-videos`; albums `genres`,
  `record-labels`; every artist `include` value; playlists `curator`; music videos `artists`,
  `genres`.
- The `origin` claim of a developer token and the lifetime ceiling of 15 777 000 seconds.
- Whether the API ever answers an id with an entry under another id (such an entry is left out).
- Whether a `next` href keeps `sort` (it is sent again with every follow-up page either way).
- That a long album or playlist pages its included `tracks` relationship with a `next` href on
  `relationships.tracks`, in the form of every other `next`: what `getAlbumTracks` and
  `getPlaylistTracks` follow.

## Terms

A summary of what Apple's documents say, not legal advice and not a statement that any use is
permitted; read the
[Apple Developer Program License Agreement](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/)
(sections 3.3.6(D), 2.6 and 2.8), the
[Apple Music Identity Guidelines](https://marketing.services.apple/apple-music-identity-guidelines)
and
[Apple's guidelines for using its trademarks](https://www.apple.com/legal/intellectual-property/guidelinesfor3rdparties.html)
yourself.

- This library ships no key and no token: every user brings their own and is bound by Apple's
  terms. Never commit or share a `.p8` key or a token.
- 3.3.6(D): "You agree not to call the MusicKit APIs or use MusicKit JS (or otherwise attempt to
  gain information through the MusicKit APIs or MusicKit JS) for purposes unrelated to
  facilitating access to Your end users' Apple Music subscriptions."
- The agreement rules out requiring payment for, or indirectly monetising, access to Apple Music.
- "album art and music-related text from the MusicKit API may not be used separately from music
  playback or managing playlists". The App Review Guidelines (4.5.2, 5.2.5) add: cover art and
  metadata only in connection with playback or playlists, not in marketing.
- The App Review Guidelines (5.2.5, 4.5.2) ask for a preview to link to the item on Apple Music;
  this library returns that link as `appleMusicUrl` (`attributes.url`).
- The agreement rules out downloading, uploading or modifying MusicKit content, and harvesting of
  data (2.6).
- 2.8: access Apple Services "only through the mechanisms provided by Apple for such access and
  only for use on Apple-branded products"; do not share access mechanisms (keys, tokens) with
  third parties; no substitute or similar service.
- The agreement requires following the Apple Music Identity Guidelines.
- A developer token's `exp` is at most 15 777 000 seconds after its `iat`. Sign on a server or at
  build time.
- The rate limit is undocumented; HTTP 429 is the signal. This library sends at most 6 requests at
  once by default and retries a 429 a bounded number of times.
- Apple and Apple Music are trademarks of Apple Inc., registered in the U.S. and other countries.
  This library is unofficial: not affiliated with, endorsed or sponsored by Apple Inc. The MIT
  licence covers the code, not the data the API returns.

## Exports

Everything `music-api-toolkit/apple-music` exports (the package root re-exports the same names).
The error base classes, `Cache`, `FetchLike` and `Logger` are exports of
[`music-api-toolkit/core`](core.md), not of this module.

### Factory

- `createAppleMusicClient`: creates a client from an `AppleMusicClientConfig`; throws `ConfigError` for an invalid one.

### Client type

- `AppleMusicClient`: the object the factory returns; every method of the [Methods](#methods) table plus `request`.

### Config and option types

- `AppleMusicClientConfig`: the factory's configuration, `staleOnError`, `onStale` and `tokenFreshness` included.
- `AppleMusicTtlConfig`: the lifetime per resource family, in milliseconds, and `maxStaleMs`.
- `AppleMusicRetryPolicy`: `attempts`, `retryStatuses`, `baseDelayMs`, `maxDelayMs`, `onLongRetryAfter`, `jitterMs`.
- `AppleMusicTokenRequest`: what `getToken` receives: `reason` (`'initial' | 'expiring' | 'recheck' | 'unauthorized'`) and, after a 401, `rejectedToken`.
- `AppleMusicUnauthorizedEvent`: what `onUnauthorized` receives: `rejectedToken`, `path`, `renewed`.
- `AppleMusicReadOptions`: the per-call options every method accepts: `storefront`, `language`, `priority`, `refresh`, `cache`.
- `AppleMusicRequestPriority`: `'high' | 'normal' | 'low'`, the queue lane.
- `AppleMusicPageOptions`: `limit` and `offset`.
- `AppleMusicCollectOptions`: `AppleMusicPageOptions` plus `maxPages` for the paged artist routes.
- `AppleMusicBatchOptions`: `chunkSize` of a multi-id method.
- `AppleMusicBatchResource`: the resources that can be fetched by a list of ids.
- `AppleMusicSearchOptions`, `AppleMusicSearchType`: options of `search`; the five searchable resource types.
- `AppleMusicSuggestionsOptions`: options of `searchSuggestions`: `kinds`, `types`, `limit`.
- `AppleMusicChartsOptions`, `AppleMusicChartType`: options of `getCharts`; the four chart types.
- `AppleMusicArtistOptions`: options of `getArtist`: `views`, `include`, `extend`.
- `AppleMusicArtistBatchOptions`: options of `getArtists`: `include`, `extend`, `chunkSize`.
- `AppleMusicArtistRelationshipOptions`: options of `getArtistAlbums` and `getArtistMusicVideos`: paging plus `sort`.
- `AppleMusicArtistRelationship`: the `include` values of an artist.
- `AppleMusicAlbumOptions`, `AppleMusicAlbumRelationship`: options of `getAlbum` and `getAlbums`; their `include` values.
- `AppleMusicSongOptions`, `AppleMusicSongRelationship`: options of `getSong` and `getSongs`; their `include` values.
- `AppleMusicPlaylistOptions`, `AppleMusicPlaylistRelationship`: options of `getPlaylist` and `getPlaylists`; their `include` values.
- `AppleMusicMusicVideoOptions`, `AppleMusicMusicVideoRelationship`: options of `getMusicVideo` and `getMusicVideos`; their `include` values.
- `AppleMusicTracksOptions`: options of `getAlbumTracks` and `getPlaylistTracks`: the read options plus `maxPages`.
- `AppleMusicRawRequestOptions`, `AppleMusicQueryValue`: options of `request`; a value of its `query`.
- `AppleMusicDeveloperTokenOptions`: options of `signAppleMusicDeveloperToken`.
- `AppleMusicSubtleCrypto`: the two WebCrypto operations signing needs, declared structurally.
- `AppleMusicArtworkSize`: `{ width, height?, format?, crop? }` for `appleMusicArtworkUrl`.

### Result types

- `AppleMusicPage`: one page of a list: `{ data, next?, missing? }`; `missing: true` when the resource the list hangs on answered 404.
- `AppleMusicTrackList`: an `AppleMusicPage` of tracks plus `truncated` (and the page's `missing`).
- `AppleMusicSearchResults`: one page per resource type.
- `AppleMusicSearchSuggestion`: a term completion or a top result.
- `AppleMusicChart`, `AppleMusicChartResults`: one chart (`chart`, `name?`, `data`, `next?`); the charts per type.
- `AppleMusicPreview`: what the two preview methods return.
- `AppleMusicSongSummary`: the flat record of `flattenAppleMusicSong`.
- `AppleMusicDeveloperTokenClaims`: what `decodeAppleMusicDeveloperToken` returns.

### Raw types

Wire-faithful: attribute names are Apple's, and everything except `name` is optional.

- `AppleMusicId`: an id as a caller may pass it, `string | number`.
- `AppleMusicArtistResource`, `AppleMusicArtistAttributes`: an artist and its attributes.
- `AppleMusicAlbumResource`, `AppleMusicAlbumAttributes`: an album and its attributes.
- `AppleMusicSongResource`, `AppleMusicSongAttributes`: a song and its attributes.
- `AppleMusicPlaylistResource`, `AppleMusicPlaylistAttributes`: a playlist and its attributes.
- `AppleMusicMusicVideoResource`, `AppleMusicMusicVideoAttributes`: a music video and its attributes.
- `AppleMusicGenreResource`: a genre: `name`, `parentId?`, `parentName?`.
- `AppleMusicStorefrontResource`: a storefront with its language tags.
- `AppleMusicTrackResource`: an entry of a `tracks` list: a song or a music video.
- `AppleMusicCatalogResource`: the union of the five searchable resources.
- `AppleMusicArtistViewName`: the names of the artist views.
- `AppleMusicArtistViewResources`: the resource each view lists, by view name.
- `AppleMusicArtistViewItem`: the resource of one view, from its name.
- `AppleMusicArtistViews`: the `views` bucket of a single-artist fetch.
- `AppleMusicNested`: a resource as it arrives nested inside another one, unchecked.
- `AppleMusicRelated`: a relationship entry: an identifier, with `attributes` only when included.
- `AppleMusicRelationship`: a relationship: `{ data, next?, href? }`.
- `AppleMusicArtwork`: an artwork template with its native size and colour hints.
- `AppleMusicEditorialNotes`: `short`, `standard`, `name`, `tagline`, inline HTML included.
- `AppleMusicPreviewAsset`: one entry of `previews`: `url`, `hlsUrl?`, `artwork?`.
- `AppleMusicContentRating`: `'explicit' | 'clean'`.

### Helpers

- `signAppleMusicDeveloperToken`: signs a developer token (ES256) with WebCrypto.
- `decodeAppleMusicDeveloperToken`: reads a token's header and payload without verifying it.
- `appleMusicArtworkUrl`: fills an artwork template for a size.
- `flattenAppleMusicSong`: a checked song as one flat `AppleMusicSongSummary`.
- `appleMusicPreviewOf`: the first usable preview of a song or music video.
- `isAppleMusicMusicVideoTrack`: whether a track entry is a music video.
- `appleMusicAlbumIdFromSongUrl`: the album id inside a song's page URL.
- `parseAppleMusicReleaseDate`: a date-only string as calendar parts.
- `appleMusicEditorialText`: plain text from editorial HTML.
- `isAppleMusicError`: whether an error is one of this module's two classes.
- `isAppleMusicEmptyRelationship`: whether an error is the 404/40403 empty-relationship answer.

### Constants

- `APPLE_MUSIC_DEFAULT_TTL`: the default lifetimes; none above 24 hours.
- `APPLE_MUSIC_DEFAULT_RETRY`: the default retry policy: 3 attempts, 500 ms base, 10 s ceiling, 500 ms jitter.
- `APPLE_MUSIC_ID_CAPS`: the ids Apple accepts in one request, per resource.
- `APPLE_MUSIC_DEFAULT_CHUNK_SIZES`: the ids per request when a call names no `chunkSize`.
- `APPLE_MUSIC_MAX_PAGES`: `100`, the most `maxPages` a call accepts.
- `APPLE_MUSIC_DEFAULT_TRACK_PAGES`: `10`, the default `maxPages` of the two track methods.
- `APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS`: `15777000`, the longest token lifetime.
- `APPLE_MUSIC_ROOT_GENRE_ID`: `'34'`, the root genre "Music".

### Errors

- `AppleMusicError`: a non-ok catalog response other than a 429; extends core's `HttpError`.
- `AppleMusicRateLimitError`: a final 429; extends core's `RateLimitError`.
- `AppleMusicErrorOptions`: the constructor options of both classes.
