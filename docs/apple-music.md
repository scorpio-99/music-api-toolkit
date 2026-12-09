# apple-music

```ts
import { createAppleMusicClient } from 'music-api-toolkit/apple-music';
```

A typed client for the Apple Music **catalog**, authorised by a developer token alone: search,
charts, artists, albums, songs, playlists, music videos, genres, storefronts and previews. It
works in Node.js, React Native/Expo and the browser, because it needs only `fetch`.

What it is not: there is no Music User Token, so no library, no playlists of a user, no
recommendations and no playback. It is not MusicKit and does not load MusicKit JS.

## Usage

```ts
import { artworkUrl, createAppleMusicClient } from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({
  token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN',
  storefront: 'gb',
  language: 'en-GB',
});

const results = await appleMusic.search('example artist', { types: ['artists'], limit: 5 });
const first = results.artists.data[0];
if (first !== undefined) {
  const artist = await appleMusic.getArtist(first.id, { views: ['top-songs', 'full-albums'] });
  console.log(artist?.attributes.name, artworkUrl(artist?.attributes.artwork, 600));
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

You need your own Apple Developer Program membership. In the developer account, under
"Certificates, Identifiers & Profiles":

1. register a Media ID (Identifiers);
2. create a key with the Media Services (MusicKit) capability and assign the Media ID (Keys);
3. download the key file `AuthKey_<KeyID>.p8`. It can be downloaded only once.

You then hold three values: the 10-character **Team ID** (Membership details), the 10-character
**Key ID** and the **`.p8` file**. Apple's documentation article "Generating developer tokens"
describes the format.

### Signing

```ts
import { readFile } from 'node:fs/promises';
import { decodeDeveloperToken, signDeveloperToken } from 'music-api-toolkit/apple-music';

const token = await signDeveloperToken({
  teamId: 'YOUR_TEAM_ID',
  keyId: 'YOUR_KEY_ID',
  privateKeyPem: await readFile('/path/outside/the/repo/AuthKey_YOURKEYID.p8', 'utf8'),
  expiresInSeconds: 60 * 60 * 24 * 30, // 30 days
});

console.log(decodeDeveloperToken(token)?.expiresAt);
```

`signDeveloperToken(options)`:

| Option             | Default                    | Meaning                                                                                             |
| ------------------ | -------------------------- | --------------------------------------------------------------------------------------------------- |
| `teamId`           | required                   | The Team ID; becomes `iss`.                                                                         |
| `keyId`            | required                   | The Key ID; becomes the header's `kid`.                                                             |
| `privateKeyPem`    | required                   | The contents of the `.p8` file (PKCS#8 PEM).                                                        |
| `expiresInSeconds` | required                   | Lifetime from `issuedAt`: an integer from 1 to `MAX_DEVELOPER_TOKEN_LIFETIME_SECONDS` (15 777 000). |
| `origin`           | none                       | Restricts the token to web origins: the `origin` claim, always emitted as an array.                 |
| `issuedAt`         | now                        | `iat` in Unix seconds.                                                                              |
| `subtle`           | `globalThis.crypto.subtle` | A WebCrypto implementation.                                                                         |

It rejects with `RangeError` for a lifetime or `issuedAt` out of range, with `TypeError` for a
malformed `teamId`, `keyId`, `origin` or key, and with `ConfigError` where WebCrypto is missing.
`examples/sign-apple-music-token.mjs` is the same thing as a command.

### Lifetime

Per Apple's documentation a lifetime (`exp − iat`) may be at most 15 777 000 seconds, about six
months; a token signed for longer is answered with 401. `expiresInSeconds` is required so that nobody gets a
six-month token without asking for one. A developer token is a bearer secret: anyone who holds it
can call the API as you until it expires, and it cannot be revoked on its own (only by revoking
the key). Prefer days or weeks, and renew.

### Sign on a server or at build time

- **React Native has no `crypto.subtle`.** `signDeveloperToken` rejects with `ConfigError` there.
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

`getToken` is called when no token is held (`reason: 'initial'`), when the held one comes within
`tokenRefreshMarginSeconds` of its `exp` (`'expiring'`), and once per 401 (`'unauthorized'`, with
`rejectedToken`). It is never called per request:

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
  same one changes nothing, and the client then lets the 401 surface.

`onUnauthorized` receives `{ rejectedToken, path, renewed }`; `path` is the path of the rejected
request, without its query. With a static `token` there is no renewal: a 401 throws, and `onUnauthorized`
is told (`renewed: false`).

### PEM pitfalls

- Pass the file's contents as they are. LF and CRLF line endings are both fine.
- A secret store or an environment variable often hands the file over with its line breaks
  spelled as the two characters `\n`. That form is accepted.
- Keep the `-----BEGIN PRIVATE KEY-----` and `-----END PRIVATE KEY-----` lines.
- The key must be the PKCS#8 file as downloaded. A key converted to SEC1
  (`-----BEGIN EC PRIVATE KEY-----`) is refused with `TypeError`: WebCrypto cannot import it.
- The error messages never quote the key.

### When Apple answers 401

- The token has expired (`decodeDeveloperToken(token)?.expiresAt`).
- `exp − iat` is above the maximum.
- `iat` lies in Apple's future: the signing machine's clock is ahead. Back-date with `issuedAt`.
- The Team ID or Key ID is wrong, or belongs to another key.
- The key was revoked, or does not have the Media Services capability.
- The signature is DER-encoded instead of the raw 64-byte JOSE form. `signDeveloperToken`
  produces the right form; this is the usual cause with tokens signed by other tools.
- The token carries an `origin` claim that does not match the page's origin.
- The token was truncated, quoted or wrapped in whitespace on its way to the client.

A feature that needs a Music User Token is not a token problem: it answers 400 or 403, or is
silently ignored.

`decodeDeveloperToken(token)` reads the header and payload without verifying the signature and
returns `{ teamId, keyId, algorithm, issuedAt, expiresAt, origin }`, or `null` for a string that
is not a JWT. It runs everywhere, React Native included.

## Configuration

`createAppleMusicClient(config)`; the configuration type is `AppleMusicClientConfig`. Exactly one
of `token` and `getToken` is required.

| Option                      | Default                         | Meaning                                                                                                                                         |
| --------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`                     | —                               | A static developer token.                                                                                                                       |
| `getToken`                  | —                               | Supplies the token; see above.                                                                                                                  |
| `onUnauthorized`            | none                            | Told about a 401, once per rejected token, after the renewal was tried. An observer, not a renewal mechanism.                                   |
| `storefront`                | `'us'`                          | Default storefront: two lower-case letters.                                                                                                     |
| `language`                  | none                            | Default `l=` language tag (`'en-GB'`). None means the storefront's own default language.                                                        |
| `fetch`                     | platform `fetch`                | Any `FetchLike`.                                                                                                                                |
| `cache`                     | own in-memory cache             | A `Cache`, or `false` to store nothing (requests in flight are still shared).                                                                   |
| `logger`                    | silent                          | `{ debug, warn }`.                                                                                                                              |
| `ttl`                       | `APPLE_MUSIC_DEFAULT_TTL`       | `Partial<AppleMusicTtlConfig>`: lifetimes per resource family, every field ending in `Ms`; see [Caching](#caching).                             |
| `concurrency`               | `6`                             | Concurrent requests of this client: an integer of at least 1.                                                                                   |
| `timeoutMs`                 | `15000`                         | Per attempt, body read included. Greater than 0.                                                                                                |
| `tokenTimeoutMs`            | `timeoutMs`                     | The deadline of one `getToken` call. Greater than 0.                                                                                            |
| `retry`                     | `APPLE_MUSIC_DEFAULT_RETRY`     | `Partial<AppleMusicRetryPolicy>`: `maxAttempts` 3, `retryStatuses` 429/500/502/503/504, `baseDelayMs` 500, `maxDelayMs` 10 000, `jitterMs` 500. |
| `tokenRefreshMarginSeconds` | `300`                           | `getToken` is asked again once the held token's `exp` is closer than this.                                                                      |
| `baseUrl`                   | `'https://api.music.apple.com'` | For tests and proxies.                                                                                                                          |

An invalid configuration throws `ConfigError` synchronously: both or neither of `token` and
`getToken`, a malformed storefront or language tag, a `timeoutMs` or `tokenTimeoutMs` of 0, a
negative or unknown `ttl` field (a misspelt name would otherwise leave its default in force
silently), a `retry` value out of range. An invalid argument of a method call is a `TypeError` or
`RangeError` instead. Two clients share nothing; create one per token.

Options every method accepts (`AppleMusicRequestOptions`):

| Option       | Default      | Meaning                                                                                                                                                                                                                                             |
| ------------ | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storefront` | the client's | Overrides the storefront for this call.                                                                                                                                                                                                             |
| `language`   | the client's | Overrides the language; `null` sends no `l=` at all.                                                                                                                                                                                                |
| `priority`   | `'normal'`   | `'high'`, `'normal'` or `'low'` (`AppleMusicPriority`): the queue lane. A background crawl never waits ahead of what a user is looking at. Any other value throws `TypeError`.                                                                      |
| `refresh`    | `false`      | Skips the stored answer, fetches, and overwrites it on success. A failed refresh throws and leaves the stored answer in place.                                                                                                                      |
| `cache`      | —            | `false`: this call neither reads nor writes the cache and shares no request in flight. `{ ttlMs }`: this call's own lifetime, for a hit and for a remembered miss alike; a finite number of at least 0 (0: fetched, not stored), else `RangeError`. |

Concurrent calls for the same answer share one request. The exception: a call that outranks a
request still waiting in the queue sends its own instead of taking over that place.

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

Ids may be passed as strings or numbers; results always carry strings. A single-resource method
resolves `null` for an id the storefront does not carry.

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

### Search

- `search` matches whole tokens and carries no prominence signal: a prefix ranks literal
  namesakes above the prominent artist, and a partial word finds no title. Options: `types`
  (default: all five of `artists`, `albums`, `songs`, `playlists`, `music-videos`), `limit`,
  `offset`. Album hits match album titles only and mix in singles. Apple's default `limit` is 5.
- `searchSuggestions` is the ranking a type-ahead wants, partial words included. Options: `kinds`
  (default `['terms', 'topResults']`), `types`, `limit` (1 to 10; above 10 the client throws
  `RangeError` before the API answers 400 with code 40005). `['topResults']` alone suppresses
  term completions. A `topResults` entry carries the full catalog resource, without
  `relationships`.
- An empty term answers the empty shape (`[]` for suggestions) without a request.
- Search answers are kept out of durable storage (`persist: false` towards the `Cache`): typed
  terms would only churn a persistent store.
- A type that was not requested or had no hits is `{ data: [] }`.

### Charts

`getCharts({ types, genre?, chart?, with?, limit?, offset? })`.

- `types` is required and not empty (else `TypeError`): `songs`, `albums`, `music-videos`,
  `playlists`. There is no artist chart.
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
(`ROOT_MUSIC_GENRE_ID`). An empty list is returned but not stored.

A genre id means the same genre in every storefront; the **set** differs: a storefront adds its
regional genres and lacks others, and `getCharts({ genre })` answers 400 for an id the request's
storefront does not carry. A genre menu with one storefront's names over another storefront's
charts therefore needs both lists:

```ts
import { createAppleMusicClient, ROOT_MUSIC_GENRE_ID } from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({ token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN', storefront: 'de' });

// Names from the `us` list, ids only where the chart's storefront carries them as well.
const [named, carried] = await Promise.all([
  appleMusic.getGenres({ storefront: 'us' }),
  appleMusic.getGenres(),
]);
const carriedIds = new Set(carried.map((genre) => genre.id));
const menu = named.filter((genre) => genre.id !== ROOT_MUSIC_GENRE_ID && carriedIds.has(genre.id));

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
  maps each name to the resource it lists). The entries inside `views` are nested, hence
  unchecked; `getArtistView(id, view)` returns one view as its own paged route with checked
  entries.
- `getArtists` has no `views` option on purpose: the multi-id endpoint does not reliably fill the
  views. Views need one `getArtist` per artist.
- `full-albums` and `singles` are editorial: one representative edition per era, not the
  discography. `getArtistAlbums` is the raw relationship: every edition, roughly ten times the
  `full-albums` view. Use it with `sort: '-releaseDate'` for "newest releases", and sort
  client-side as well; use the views for "their albums".
- `sort` is undocumented by Apple but honoured on `albums` and `music-videos`.
- A 404 of `getArtistView`, `getArtistAlbums` or `getArtistMusicVideos` never throws. An artist
  without entries (404 with code 40403) answers an empty page, remembered like any page. An
  artist id the storefront does not carry (any other 404) answers an empty page as well,
  remembered for `ttl.notFoundMs` only.

### Songs, albums, playlists, music videos

- `include: ['artists']` on songs is the authoritative performer source: one relationship entry
  per real performer, in credit order. `attributes.artistName` is a flattened credit string; no
  string rule separates a collaboration from a band whose name contains a comma or `&`. An artist
  Apple parks in the track title ("… (feat. X)") has no entry.
- `include: ['albums']` on songs is the reliable song → album bridge. Songs inside artist views
  and charts carry no album relationship; `albumIdFromSongUrl` reads the id from the page URL.
- The `tracks` of an album or playlist mix songs and music videos in one array, told apart by
  `type`. A music video's preview is a video file: check `isMusicVideoTrack` before handing an
  entry to an audio player.
- `relationships.tracks.data` on an album or playlist holds nested, unchecked entries
  (`AppleMusicNested<AppleMusicTrackResource>`). `getAlbumTracks(id)` and `getPlaylistTracks(id)`
  return the same entries checked (a name, a `type`; an entry without a wire `type` reads as a
  song) as an `AppleMusicTrackList`: `{ data, truncated, next? }`, and `{ data: [], truncated:
false }` for an unknown id.
- Both return the list whole: a `next` on the `tracks` relationship is followed, up to `maxPages`
  pages (`AppleMusicTracksOptions`; default `APPLE_MUSIC_TRACK_PAGE_CAP`, 10, the page inside the
  album or playlist answer included; an integer of at least 1, else `RangeError`). When the cap
  cuts the list, `truncated` is `true` and `next` is Apple's href for the first page that was
  not read; otherwise `truncated` is `false` and there is no `next`.
- `include` on albums is sent exactly as listed: name `tracks` rather than relying on Apple's
  defaults.
- The first page of `getAlbumTracks(id)` shares the cache entry of
  `getAlbum(id, { include: ['tracks'] })`, and that of `getPlaylistTracks(id)` the entry of
  `getPlaylist(id, { include: ['tracks'] })`; every followed page is a cache entry of its own.
- Label, ℗ line and composer of a music video come with `include: ['albums', 'songs']`.

### Previews

`getSongPreview` and `getMusicVideoPreview` return `{ id, type, url, hlsUrl?, appleMusicUrl?, name, artistName, artwork? }`,
or `null` when the item is unknown or has no preview in this storefront. `appleMusicUrl` is the
item's page on Apple Music: Apple's terms want a preview to link there. The two methods share the
cache entries of `getSong(id)` and `getMusicVideo(id)`.

### The escape hatch

`request<T>(path, { query, ...options })` sends any GET through the same pipeline (token, queue,
retries, 401 renewal, errors) and resolves with the parsed document untouched.

- `path` is what follows the storefront (`'/albums/123'`), a `next` href exactly as Apple returned
  it, or a route outside the catalog written from the API root (`'/v1/storefronts'`): a path that
  starts with `/v1/` is never appended to the storefront. A `next` href that names another
  storefront than the request's throws `TypeError`.
- `query` is added to what the path carries; a name given there wins over the same name in the
  path.
- It is not cached unless you pass `cache: { ttlMs }`, and then under an entry of its own: it
  never reads what a typed method stored for the same route (a remembered miss, an empty page
  standing in for a 404), and the typed methods do not read its entries.
- Every non-ok answer throws, a 404 included; `isEmptyRelationship(error)` recognises Apple's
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

Above the cap the API answers 400 with code 40010. `chunkSize` overrides the default per call; a
value above the cap throws `RangeError` before any request. Songs sit below their cap on purpose:
with `include`, a 300-song answer is very large. The ids are de-duplicated and sorted before they
are cut into chunks, so the cache entries do not depend on the caller's order. If one chunk fails,
the whole call rejects; the chunks that succeeded stay cached. An entry under an id that was not
asked for is left out.

Paged methods (`getArtistView`, `getArtistAlbums`, `getArtistMusicVideos`) take `limit`, `offset`
and `maxPages`. `maxPages` defaults to 1, the first page only: a catalog anomaly must not turn one
call into an unbounded crawl. Following stops at a missing `next` and at an empty page; the
returned page carries the `next` href that was not followed, if any. Each page is a cache entry
of its own. A follow-up request carries every query parameter of the first one that Apple's
`next` does not name itself (`limit`, `sort`, the language); `offset` always comes from `next`.
A `limit`, `offset` or `maxPages` that is not an integer in range throws `RangeError`.

## Reliability

- **Concurrency.** Apple documents no rate limit; a 429 is the only signal. The client sends at
  most 6 requests at once and orders the queue by `priority`.
- **Retries.** 429, 500, 502, 503 and 504 are retried, up to 3 attempts in total, with
  exponential back-off and jitter. A timeout, a network failure and a 401 are not retried. The
  queue slot is given back during a back-off, and the repeat queues again at the caller's
  priority.
- **No retry above the `Retry-After` cap.** A `Retry-After` up to `retry.maxDelayMs` is waited
  out. A response that asks for a longer pause is not retried: a repeat after the capped delay
  would be one more request the server has said it will refuse. The error surfaces at once with
  its `retryAfterMs` (`AppleMusicRateLimitError` for a 429).
- **401.** Expired or revoked: a pause cannot fix it. The client asks `getToken` once for a
  different token and repeats the request with it, outside the retry budget.
- **404.** On a single resource it is the answer `null`, remembered for 10 minutes
  (`ttl.notFoundMs`): a pre-release id appears later. On a relationship or view route, code 40403
  is an empty page with the route's own lifetime, and any other 404 is an empty page remembered
  for `ttl.notFoundMs`. On a multi-id route and on `request()` a 404 throws.
- **Never stale.** A failure always surfaces, with or without `refresh`: an outage is not papered
  over with an old answer the caller cannot tell from a fresh one. A failed `refresh` leaves the
  stored answer in place for later reads inside its lifetime.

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

No default is above 24 hours: catalog content is not held longer unless you say so. A miss is
never remembered for longer than the answer's own lifetime. Storefront and language are part of
every cache key. Not stored are: an error, a chart answer in which every requested type is empty,
an empty genre list and an empty storefront list.

## Helpers

| Helper                       | Does                                                                                                                                                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `artworkUrl(artwork, size)`  | Fills an artwork template: `{w}`, `{h}` and, where a template has them, `{c}` and `{f}`. A number is a square; `{ width, height?, format?, crop? }` (`AppleMusicArtworkSize`) names the rest. `undefined` for a missing template. Ask for the size of the slot in device pixels. |
| `flattenSong(song)`          | A checked song (`AppleMusicSongResource`) as one flat record (`AppleMusicSongSummary`): performers from the relationship, album id with URL fallback, a missing duration stays `undefined`.                                                                                      |
| `previewOf(resource)`        | The first usable preview of a song or music video, or `undefined`. Takes a nested entry as well.                                                                                                                                                                                 |
| `isMusicVideoTrack(track)`   | Whether an entry of a mixed `tracks` array is a music video. Takes a nested entry as well.                                                                                                                                                                                       |
| `albumIdFromSongUrl(url)`    | The album id inside a song's page URL.                                                                                                                                                                                                                                           |
| `parseReleaseDate(value)`    | `'2026'`, `'2026-03'`, `'2026-03-14'` as `{ year, month?, day? }`, else `null`.                                                                                                                                                                                                  |
| `editorialText(html)`        | Plain text from editorial notes and playlist descriptions, which carry inline HTML; `null` when nothing is left.                                                                                                                                                                 |
| `isEmptyRelationship(error)` | Whether an error is the 404/40403 "No related resources" answer.                                                                                                                                                                                                                 |
| `ROOT_MUSIC_GENRE_ID`        | `'34'`: the root node "Music", which `/genres` lists alongside the real genres.                                                                                                                                                                                                  |

`artworkUrl` details: `format` defaults to `'jpg'` (`'jpg'`, `'png'`, `'webp'`) and `crop` to
`'bb'`, the code Apple's own templates carry in that place (the image fitted into the box,
uncropped); other crop codes are not documented by Apple. Sizes are rounded up to whole pixels and
nothing is clamped to the artwork's native size. A size below 1 throws `RangeError`, a `crop` that
is not letters and digits throws `TypeError`.

`flattenSong` takes a checked song only. A nested entry (a view bucket, a `tracks` relationship)
has optional `attributes` and does not type-check there: fetch the songs through `getSongs`,
`getArtistView` or `getAlbumTracks` first.

```ts
import {
  artworkUrl,
  createAppleMusicClient,
  flattenSong,
  parseReleaseDate,
} from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({ token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN' });

const songs = await appleMusic.getSongs(['1000000101', '1000000102'], { include: ['artists', 'albums'] });
for (const song of songs.map(flattenSong)) {
  const released = parseReleaseDate(song.releaseDate);
  console.log(
    song.name,
    song.artists.map((artist) => artist.name),
    song.albumId,
    released?.year,
    artworkUrl(song.artwork, { width: 300, format: 'webp', crop: 'bb' }),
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

| Error                                        | When                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                | An invalid configuration, thrown by `createAppleMusicClient`; `signDeveloperToken` where WebCrypto is missing.                                                                                                                                                                                           |
| `TypeError`, `RangeError`                    | Invalid arguments of a call, before any request: storefront, language tag, id, `priority`, a path or `next` href (`TypeError`); `chunkSize`, suggestion `limit`, `limit`/`offset`/`maxPages` of a paged method, a per-call `cache.ttlMs` that is negative or not finite, an artwork size (`RangeError`). |
| `AppleMusicError`                            | A non-ok catalog response left after the retries, other than a 429. Extends `HttpError`; adds `path`, `storefront`, `title`, `detail`; `code` is Apple's (`40403`, `40010`, `40005`, …).                                                                                                                 |
| `AppleMusicRateLimitError`                   | A final 429, or a 429 whose `Retry-After` is above `retry.maxDelayMs`. Extends core's `RateLimitError` (`instanceof RateLimitError` holds, `retryAfterMs` is set) and carries the same `path`, `storefront`, `title`, `detail`. It is not an `AppleMusicError`: a class has one parent.                  |
| `TimeoutError`, `NetworkError`, `ParseError` | No answer in time (also from `getToken` past `tokenTimeoutMs`), a failed connection, an ok answer that is not JSON.                                                                                                                                                                                      |

No error carries the token: not in the message, not in a field. Messages and log lines carry the
path without its query, so a search term does not reach them; `url` is redacted to origin and
path. `path` on `AppleMusicError` and `AppleMusicRateLimitError` is the path without its query as
well, and `storefront` is empty for the storefront-less routes.

## Known limitations

- `getAlbumTracks` and `getPlaylistTracks` read 10 pages at most by default; a longer list comes
  back with `truncated: true`. Raise `maxPages`, or go on from `next` with `request()`.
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
- Whether a `next` href keeps `sort` (it is sent again with every follow-up page either way).
- That a long album or playlist pages its included `tracks` relationship with a `next` href on
  `relationships.tracks`, in the form of every other `next`: what `getAlbumTracks` and
  `getPlaylistTracks` follow.

## Terms

A summary, not legal advice; read the
[Apple Developer Program License Agreement](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/)
(sections 3.3.6(D), 2.6 and 2.8), the
[Apple Music Identity Guidelines](https://marketing.services.apple/apple-music-identity-guidelines)
and
[Apple's guidelines for using its trademarks](https://www.apple.com/legal/intellectual-property/guidelinesfor3rdparties.html)
yourself.

- Every user needs their **own** Apple Developer Program membership and key. This project ships
  none. Never commit or share a `.p8` key or a token, and do not share access mechanisms with
  third parties.
- 3.3.6(D): "You agree not to call the MusicKit APIs or use MusicKit JS (or otherwise attempt to
  gain information through the MusicKit APIs or MusicKit JS) for purposes unrelated to
  facilitating access to Your end users' Apple Music subscriptions."
- Do not require payment for, or indirectly monetise, access to Apple Music.
- "album art and music-related text from the MusicKit API may not be used separately from music
  playback or managing playlists". The App Review Guidelines (4.5.2, 5.2.5) add: cover art and
  metadata only in connection with playback or playlists, not in marketing.
- A preview needs a link to the item on Apple Music (`appleMusicUrl`, `attributes.url`).
- No downloading, uploading or modifying of content obtained through the API; no harvesting of
  data (2.6).
- 2.8: access Apple Services "only through the mechanisms provided by Apple for such access and
  only for use on Apple-branded products". Read it before building for other platforms.
- Follow the Apple Music Identity Guidelines for badges, naming and attribution.
- The rate limit is undocumented. Keep concurrency modest and cache within the limits above.
- Apple and Apple Music are trademarks of Apple Inc., registered in the U.S. and other countries.
  This library is not affiliated with, endorsed or sponsored by Apple Inc.
