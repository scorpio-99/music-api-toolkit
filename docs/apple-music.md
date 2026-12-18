# apple-music

```ts
import { createAppleMusicClient } from 'music-api-toolkit/apple-music';
```

A typed client for the Apple Music **catalog**, authorised by a developer token alone: search,
charts, artists, albums, songs, playlists, music videos, genres, storefronts and previews. It needs
only `fetch`. The factory returns an `AppleMusicClient`.

The client runs technically on Node.js, React Native and in browsers. Whether your use on that
platform and for that purpose is covered by your agreement with Apple is yours to check: see
[Terms](#terms) before you build on it.

What it is not: there is no Music User Token, so no library, no playlists of a user, no
recommendations and no playback. It is not MusicKit and does not load MusicKit JS.

The names this page uses from core (errors and their guards, `Cache`, `Logger`, `RequestPriority`,
`QueueTicket`, `StaleAnswerEvent`, `StallBreakerOptions`, …) are documented in [core.md](core.md);
the root entry exports them too.

Contents:

- [Usage](#usage)
- [Getting a developer token](#getting-a-developer-token)
- [Configuration](#configuration)
- [Storefront and language](#storefront-and-language)
- [Methods](#methods)
- [Batching and paging](#batching-and-paging)
- [Behaviour and the provider rule behind it](#behaviour-and-the-provider-rule-behind-it)
- [Caching](#caching)
- [Helpers](#helpers)
- [Errors](#errors)
- [Known limitations](#known-limitations)
- [Unverified against the live API](#unverified-against-the-live-api)
- [Terms](#terms)
- [Exports](#exports)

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

Failures throw; `null` and an empty list are answers, never a swallowed error. Every result is
deep-frozen: callers that read the same entry share one object, and writing to it throws in
strict-mode code. Copy a result before you change it.

## Getting a developer token

The Apple Music API authorises every request with a developer token: a JSON Web Token signed with
ES256 by a private key of your Apple Developer account. The library ships none.

### Where the key comes from

You need a paid Apple Developer Program membership of your own. Apple's developer documentation is
the authority on the steps; as read on 2026-12-09 they were, in the developer account under
"Certificates, Identifiers & Profiles":

1. register a Media ID (Identifiers);
2. create a key with the Media Services (MusicKit) capability and assign the Media ID (Keys);
3. download the key file `AuthKey_<KeyID>.p8`.

You then hold three values: the **Team ID**, the **Key ID** (each ten upper-case letters and
digits; the signer refuses anything else) and the **`.p8` file**.

### Signing

```ts
import { readFile } from 'node:fs/promises';
import { decodeAppleMusicDeveloperToken, signAppleMusicDeveloperToken } from 'music-api-toolkit/apple-music';

const token = await signAppleMusicDeveloperToken({
  teamId: 'TEAM123456', // yours: 10 upper-case letters and digits
  keyId: 'KEY1234567', // yours: 10 upper-case letters and digits
  privateKeyPem: await readFile('/path/outside/the/repo/AuthKey_YOURKEYID.p8', 'utf8'),
  expiresInMs: 30 * 86_400_000, // 30 days
});

const expiresAtMs = decodeAppleMusicDeveloperToken(token)?.expiresAtMs;
console.log(expiresAtMs === undefined ? 'no exp' : new Date(expiresAtMs).toISOString());
```

`signAppleMusicDeveloperToken(options)` resolves with the token string; `options` is an
`AppleMusicDeveloperTokenOptions`:

| Option          | Default                    | Meaning                                                                                                                                                                                                            |
| --------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `teamId`        | required                   | The Team ID; becomes `iss`. Ten upper-case letters and digits.                                                                                                                                                     |
| `keyId`         | required                   | The Key ID; becomes the header's `kid`. Ten upper-case letters and digits.                                                                                                                                         |
| `privateKeyPem` | required                   | The contents of the `.p8` file (PKCS#8 PEM).                                                                                                                                                                       |
| `expiresInMs`   | required                   | Lifetime from `issuedAtMs`, in ms: an integer from `1000` to `APPLE_MUSIC_MAX_TOKEN_LIFETIME_MS` (`15777000000`). `exp` is `iat` plus the whole seconds of it.                                                     |
| `origin`        | none                       | Restricts the token to web origins: the `origin` claim, always emitted as an array.                                                                                                                                |
| `issuedAtMs`    | `Date.now()`               | When the token is issued, in epoch ms; `iat` is its whole seconds. Back-date it against clock skew. A figure below `1e11` is taken for seconds, one from the start of 2100 on as a unit mistake; both are refused. |
| `subtle`        | `globalThis.crypto.subtle` | A WebCrypto implementation (`AppleMusicSubtleCrypto`: `importKey(format, keyData: ArrayBuffer, …)` and `sign(algorithm, key, data: ArrayBuffer)`, declared structurally).                                          |

It rejects with `RangeError` for an `expiresInMs` outside its range and for an `issuedAtMs` that is
negative, not finite, looks like seconds ("`issuedAtMs` is epoch MILLISECONDS; … looks like
seconds") or lies past the start of 2100 ("… lies past the year 2100"); with `TypeError` for an unknown option, a malformed `teamId`, `keyId` or `origin`, and a
key that is not the P-256 PKCS#8 file; and with `ConfigError` where WebCrypto is missing. Every
message starts with `apple-music: `; none quotes the key or an id. The `cause` of a failed key
import or signature is an `Error` carrying only the name of the platform's error, so that no key
material can reach it. `examples/sign-apple-music-token.mjs` is the same thing as a command.

### Lifetime

Per Apple's documentation a lifetime (`exp − iat`) may be at most 15,777,000 seconds, about six
months (`APPLE_MUSIC_MAX_TOKEN_LIFETIME_MS`). `expiresInMs` is required so that nobody gets a
six-month token without asking for one. A developer token is a bearer secret: anyone who holds it
can call the API as you until it expires. Prefer days or weeks, and renew.

### Sign on a server or at build time

- **React Native has no `crypto.subtle`.** `signAppleMusicDeveloperToken` rejects with
  `ConfigError` there.
- **A browser has it, but a key in a browser is a published key.** The same holds for a key bundled
  into a mobile app.
- The private key belongs on a server or in a build step. Never commit it, and never commit a
  token.

The pattern: an endpoint of yours returns a token, and the client's `getToken` calls it.

```ts
import { createAppleMusicClient } from 'music-api-toolkit/apple-music';

// Your app's own credential for your own server: a session, an app attestation, …
declare function yourAppCredential(): Promise<string>;

const appleMusic = createAppleMusicClient({
  getToken: async ({ reason }) => {
    const response = await fetch(`https://your-server.example/apple-music-token?reason=${reason}`, {
      headers: { Authorization: `Bearer ${await yourAppCredential()}` },
    });
    if (!response.ok) throw new Error(`token endpoint answered ${response.status}`);
    return await response.text();
  },
  onUnauthorized: ({ renewed }) => console.warn('Apple Music rejected the token; renewed:', renewed),
  tokenTimeoutMs: 5_000,
});
```

Such an endpoint hands a bearer secret to whoever can call it: restrict it to your own app (your
own authentication, a rate limit, a short token lifetime, and for a web app the `origin` claim).
Whether handing a token to your app's clients this way is within section 2.8 of the agreement (which,
its exceptions aside, rules out sharing access to the mechanisms Apple provides for the use of its
services with any third party) is for Apple's documentation to answer, not for this page.

`getToken` receives an `AppleMusicTokenRequest` (`{ reason, rejectedToken? }`) and returns the token
or a promise of it; the answer is trimmed. It is called when no token is held (`reason:
'initial'`), when the held one comes within `tokenRefreshMarginMs` of its `exp` (`'expiring'`), and
once per 401 (`'unauthorized'`, with `rejectedToken`). It is never called per request:

- Concurrent requests join one call.
- The `'expiring'` ask is paced: while the held token stays inside the margin (a device clock
  running fast, an endpoint that vends its stored copy or a short lifetime), it is repeated at most
  once per 60 seconds, and the requests in between go out with the held token. A 401 is not paced;
  it starts a renewal at once.
- A call that does not settle within `tokenTimeoutMs` (default: `timeoutMs`) counts as failed. The
  call runs before the request takes a place in the queue, so a supplier that hangs holds up only
  the requests waiting for it.
- A failed `'initial'` ask rejects the waiting requests: with the supplier's own error, with
  `TimeoutError` at the deadline, with `ConfigError` for an answer that is not a non-empty string.
  The next request asks again. A failed `'expiring'` ask is logged at `warn` and the held token is
  used; if that one has run out, Apple's 401 starts a renewal.
- An `'expiring'` or `'recheck'` answer that arrives after a 401 has replaced the held token does not
  take the place of the renewed one.
- For `'unauthorized'` your endpoint must sign a **new** token: handing back the rejected one
  changes nothing, and the client then throws the 401. So does a supplier that fails at that point.
- A supplier that throws or rejects never becomes an unhandled rejection.

Who decides that the held token is still the one to use is `tokenFreshness`:

| `tokenFreshness`     | The supplier is asked                                                                                                      | Use it when                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'expiry'` (default) | when no token is held, inside `tokenRefreshMarginMs` of the token's `exp`, after a 401                                     | `getToken` signs a token on demand, or fetches one that is only ever replaced near its `exp`. The token's own `exp` is then the whole truth.                                                        |
| `'supplier'`         | as above, and again whatever `exp` says (`reason: 'recheck'`), at most once per 60 seconds, one call shared by the waiters | `getToken` hands out a token it does not sign: a server endpoint, a remote configuration, a store another part of the app renews. Such a source can rotate or revoke a token long before its `exp`. |

Under `'supplier'` a `recheck` is not waited for: the request that starts it goes out with the held
token, and the answer is held for the requests after it (a token revoked in between costs one 401
and its renewal). An `'expiring'` ask is waited for. A failed ask keeps the held token and is
logged, and a 401 still starts a renewal at once. With a static `token` the option is a
`ConfigError`.

`onUnauthorized` receives an `AppleMusicUnauthorizedEvent`, `{ rejectedToken, path, renewed }`;
`path` is the path of the rejected request, without its query. `rejectedToken` is the token in
full, so that you can tell which one it was: do not log the event as it stands. The callback may
return a promise; its outcome is not waited for and cannot fail the request (a throw or a
rejection is logged at `warn` as `apple-music: onUnauthorized failed`). With a static `token` there
is no renewal: a 401 throws, and `onUnauthorized` is told (`renewed: false`).

### PEM pitfalls

- Pass the file's contents as they are. LF and CRLF line endings are both fine.
- A secret store or an environment variable often hands the file over with its line breaks spelled
  as the two characters `\n`. That form is accepted.
- Keep the `-----BEGIN PRIVATE KEY-----` and `-----END PRIVATE KEY-----` lines.
- The key must be the PKCS#8 file as downloaded. A key converted to SEC1
  (`-----BEGIN EC PRIVATE KEY-----`) is refused with `TypeError`: WebCrypto cannot import it.
- The error messages never quote the key.

### When Apple answers 401

Causes worth checking; the list is this library's troubleshooting aid, not a statement by Apple:

- The token has expired (`decodeAppleMusicDeveloperToken(token)?.expiresAtMs`).
- `exp − iat` is above the maximum Apple's documentation names.
- `iat` lies in Apple's future: the signing machine's clock is ahead. Back-date with `issuedAtMs`.
- The Team ID or Key ID is wrong, or belongs to another key.
- The key was revoked, or does not have the Media Services capability.
- The signature is DER-encoded instead of the raw 64-byte JOSE form.
  `signAppleMusicDeveloperToken` produces the right form; tokens signed by other tools often do
  not.
- The token carries an `origin` claim that does not match the page's origin.
- The token was truncated, quoted or wrapped in whitespace on its way to the client.

A feature that needs a Music User Token is not a token problem: with a developer token it answers
400 or is silently ignored.

`decodeAppleMusicDeveloperToken(token)` reads the header and payload without verifying the
signature and returns an `AppleMusicDeveloperTokenClaims`,
`{ teamId?, keyId?, algorithm?, issuedAtMs?, expiresAtMs?, origin? }` (`iat` and `exp` × 1,000, in
epoch ms; a claim the token lacks is absent), or `null` for a string that is not a JWT. It runs
everywhere, React Native included. It is for comparing `expiresAtMs` with `Date.now()`, never proof
that a token is genuine.

## Configuration

`createAppleMusicClient(config)` returns an `AppleMusicClient`. The configuration type is
`AppleMusicClientConfig`: the `AppleMusicClientBaseConfig` fields below plus exactly one of `token`
and `getToken` (with `tokenFreshness` only beside `getToken`).

| Option                 | Default                              | Meaning                                                                                                                                                                                                               |
| ---------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`                | —                                    | A static developer token, trimmed before use.                                                                                                                                                                         |
| `getToken`             | —                                    | `(request: AppleMusicTokenRequest) => string \| Promise<string>`: supplies the token; see [above](#sign-on-a-server-or-at-build-time).                                                                                |
| `tokenFreshness`       | `'expiry'`                           | `'expiry' \| 'supplier'`: who decides that the held token is still the one to use. Only with `getToken`.                                                                                                              |
| `onUnauthorized`       | none                                 | Told about a 401 (`AppleMusicUnauthorizedEvent`), once per rejected token, after the renewal was tried. An observer, not a renewal mechanism.                                                                         |
| `storefront`           | `'us'`                               | Default storefront: two lower-case letters.                                                                                                                                                                           |
| `language`             | none                                 | Default `l=` language tag (`'en-GB'`). None means the storefront's own default language.                                                                                                                              |
| `fetch`                | platform `fetch`                     | Any `FetchLike`. It sees the `Authorization` header with the token.                                                                                                                                                   |
| `cache`                | own in-memory cache                  | A `Cache`, or `false` to store nothing (requests in flight are still shared). See [Caching](#caching).                                                                                                                |
| `logger`               | silent                               | A `Logger`. A logger that throws or rejects never fails a request; a token inside a line is replaced with `[redacted]`.                                                                                               |
| `ttl`                  | `APPLE_MUSIC_DEFAULT_TTL`            | `AppleMusicTtlConfig`: lifetimes per resource family in ms; a field left out or `undefined` keeps its default, `0` stores nothing. See [Caching](#caching).                                                           |
| `staleOnError`         | `'never'`                            | `StaleOnError`: whether a read whose request failed may be answered from an older stored copy. See [Behaviour](#behaviour-and-the-provider-rule-behind-it).                                                           |
| `onStale`              | none                                 | `(event: StaleAnswerEvent) => unknown`, called every time a read is answered from an older copy because its request failed. Its outcome is not waited for and cannot fail the read.                                   |
| `concurrency`          | `6`                                  | Concurrent requests of this client: an integer of at least 1.                                                                                                                                                         |
| `timeoutMs`            | `15000`                              | Per attempt, body read included, from the moment the request is sent; queue time is not part of it. Greater than 0.                                                                                                   |
| `maxQueueMs`           | `false`                              | The longest a request waits for its turn (a slot, a pause), a positive number or `false` (no bound). A request not sent in time rejects with `TimeoutError` (`queued: true`), unsent.                                 |
| `stallBreaker`         | `{ failures: 2, cooldownMs: 10000 }` | `StallBreakerOptions` or `false`: after that many sent requests in a row timed out or lost their connection, every request is refused with `StalledError` for `cooldownMs`.                                           |
| `tokenTimeoutMs`       | `timeoutMs`                          | The deadline of one `getToken` call. Greater than 0.                                                                                                                                                                  |
| `retry`                | `APPLE_MUSIC_DEFAULT_RETRY`          | `AppleMusicRetryConfig`; see [Behaviour](#behaviour-and-the-provider-rule-behind-it).                                                                                                                                 |
| `tokenRefreshMarginMs` | `300000`                             | `getToken` is asked again once the held token's `exp` is closer than this. At least 0.                                                                                                                                |
| `baseUrl`              | `'https://api.music.apple.com'`      | For tests and proxies. **The developer token is sent to this host.** `https://host[:port][/path]` only: no other scheme, no user name or password, query, fragment or `.`/`..` segment. Trailing slashes are dropped. |
| `allowLoopbackHttp`    | `false`                              | `true` also accepts `http://` for a loopback host (`localhost`, `127.x.x.x`, `[::1]`) as `baseUrl`, for a local test server.                                                                                          |

`retry` (`AppleMusicRetryConfig`, every field optional; one left out or `undefined` takes its value
from `APPLE_MUSIC_DEFAULT_RETRY`):

| Field              | Default                     | Meaning                                                                                                                            |
| ------------------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `attempts`         | `3`                         | Total attempts per request, the first included; an integer of at least 1 (1 never repeats).                                        |
| `retryStatuses`    | `[429, 500, 502, 503, 504]` | Statuses that are repeated: integers from 100 to 599.                                                                              |
| `baseDelayMs`      | `500`                       | The pause after a throttle answer without a usable `Retry-After`, and the first back-off of any other repeated status. At least 0. |
| `maxDelayMs`       | `10000`                     | The longest pause a request waits out, and the ceiling of a back-off. At least 0.                                                  |
| `onLongRetryAfter` | `'fail'`                    | `'fail' \| 'clamp'`: what happens with a pause above `maxDelayMs`.                                                                 |
| `jitterMs`         | `500`                       | Uniform random `0..jitterMs` added to the back-off of a status that is not a throttle answer. At least 0.                          |

An invalid configuration throws `ConfigError` synchronously: no configuration object, both or
neither of `token` and `getToken`, an empty `token`, a `getToken`, `onUnauthorized` or `onStale`
that is not a function, a malformed storefront or language tag, a number out of its range, a
`retryStatuses` entry that is not an integer from 100 to 599, a `staleOnError`, `tokenFreshness` or
`retry.onLongRetryAfter` that is not one of its values (or `tokenFreshness` beside a static
`token`), a `baseUrl` that breaks the rule above, a `logger` that is not an object, `null` for any
option (leave it out, or pass `undefined`, for its default), and an unknown option at the top level
or inside `ttl` or `retry` (a misspelt name would otherwise leave its default in force silently). An
invalid argument of a method call is a `TypeError` or `RangeError` instead. Two clients share
nothing: no queue, no pause, no cache. Create one per token.

Options every method accepts (`AppleMusicReadOptions`; the two storefront routes take them without
`storefront`):

| Option       | Default      | Meaning                                                                                                                                                                                                           |
| ------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storefront` | the client's | Overrides the storefront for this call.                                                                                                                                                                           |
| `language`   | the client's | Overrides the language; `null` sends no `l=` at all.                                                                                                                                                              |
| `priority`   | `'normal'`   | `RequestPriority` (`'high'`, `'normal'` or `'low'`): the queue lane. Anything else is a `TypeError`.                                                                                                              |
| `refresh`    | `false`      | Skips the stored answer, fetches, and overwrites it on success. A failed refresh throws and leaves the stored answer in place (under `staleOnError: 'reads-and-refresh'` it resolves with that answer instead).   |
| `cache`      | —            | `false`: this call neither reads nor writes the cache and shares no request in flight. `{ ttlMs }`: this call's own lifetime, for the read as well as for the write (see [Caching](#caching)); else `RangeError`. |
| `ticket`     | one per call | A `QueueTicket` from `createQueueTicket()`: the logical call this read belongs to. Anything else is a `TypeError`.                                                                                                |
| `maxQueueMs` | the client's | This call's `maxQueueMs`: a positive number or `false`, else `RangeError` before any request.                                                                                                                     |

Within a priority, the requests of the client are served by call, in the order the calls first
queued, then by arrival. Every request of one call (the pages of a walk, the chunks of an id list,
a repeat) carries that call's ticket and keeps the call's place. Pass one ticket to the reads that
make up one piece of work done in steps (an album, then its tracks, then its artists) and they keep
their place instead of going to the back behind everything that started after the first.

## Storefront and language

The catalog is per storefront: availability, charts, the genre set and the default language differ.
Both `storefront` and `language` are client defaults that each call can override, and both are
part of every cache key.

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
follow the storefront. A storefront is validated as two lower-case letters and a language as a tag
like `en-GB` before any request; a malformed one throws `TypeError` on a call.

## Methods

Ids may be passed as strings or numbers (`AppleMusicId`), except playlist ids, which are strings;
results always carry strings. An id is trimmed; an empty one, `.`, `..` and text that is not
well-formed (a lone surrogate) throw `TypeError` before any request.

**The 404 rule.** A single-resource method (`getArtist`, `getAlbum`, `getSong`, `getPlaylist`,
`getMusicVideo`, `getStorefront`, the two preview methods) resolves `null` for an id the storefront
does not carry; it does not throw. A list that belongs to such an id (`getArtistView`,
`getArtistAlbums`, `getArtistMusicVideos`, `getAlbumTracks`, `getPlaylistTracks`) resolves empty
with `missing: true`. A multi-id method leaves out an id Apple does not return. Every other 404 is
an `AppleMusicError` with `status` 404: of a multi-id route, of search and charts, and of
`request()`.

Two levels of promise hold for the results. An entry at the **top level** of a method's result is
checked: it has `attributes.name`, and its `type` is set (the wire leaves it out in places);
malformed entries are dropped. An entry **nested** inside such a resource (a view bucket of
`getArtist(id, { views })`, a `tracks` relationship) is passed through as Apple sent it and typed
`AppleMusicNested<…>`: `type` and `attributes` are optional and every attribute may be missing. Read
those defensively, or use the route that returns the same entries checked: `getArtistView`,
`getAlbumTracks`, `getPlaylistTracks`. An ok answer without the member its route promises (`data`,
or `results` for search and charts) is a `ParseError` and is not stored.

URLs in a result (`attributes.url`, `artistUrl`, artwork templates, preview URLs) are Apple's text,
passed through unchecked: check the scheme before you put one into a link.

| Method                               | Endpoint                                            | Returns                                                    | Default TTL              |
| ------------------------------------ | --------------------------------------------------- | ---------------------------------------------------------- | ------------------------ |
| `search(term, options?)`             | `/search`                                           | `AppleMusicSearchResults`                                  | 60 s                     |
| `searchSuggestions(term, options?)`  | `/search/suggestions`                               | `readonly AppleMusicSearchSuggestion[]`                    | 60 s                     |
| `getCharts(options)`                 | `/charts`                                           | `AppleMusicChartResults`                                   | 30 min                   |
| `getArtist(id, options?)`            | `/artists/{id}`                                     | `AppleMusicArtistResource \| null`                         | 6 h; 30 min with `views` |
| `getArtists(ids, options?)`          | `/artists?ids=`                                     | `readonly AppleMusicArtistResource[]`                      | 6 h                      |
| `getArtistView(id, view, options?)`  | `/artists/{id}/view/{view}`                         | `AppleMusicRelationshipPage<AppleMusicArtistViewItem<V>>`  | 3 h                      |
| `getArtistAlbums(id, options?)`      | `/artists/{id}/albums`                              | `AppleMusicRelationshipPage<AppleMusicAlbumResource>`      | 3 h                      |
| `getArtistMusicVideos(id, options?)` | `/artists/{id}/music-videos`                        | `AppleMusicRelationshipPage<AppleMusicMusicVideoResource>` | 3 h                      |
| `getAlbum(id, options?)`             | `/albums/{id}`                                      | `AppleMusicAlbumResource \| null`                          | 6 h                      |
| `getAlbums(ids, options?)`           | `/albums?ids=`                                      | `readonly AppleMusicAlbumResource[]`                       | 6 h                      |
| `getAlbumTracks(id, options?)`       | `/albums/{id}` with `tracks`, then `tracks.next`    | `AppleMusicTrackList`                                      | 6 h                      |
| `getSong(id, options?)`              | `/songs/{id}`                                       | `AppleMusicSongResource \| null`                           | 24 h                     |
| `getSongs(ids, options?)`            | `/songs?ids=`                                       | `readonly AppleMusicSongResource[]`                        | 24 h                     |
| `getPlaylist(id, options?)`          | `/playlists/{id}`                                   | `AppleMusicPlaylistResource \| null`                       | 6 h                      |
| `getPlaylists(ids, options?)`        | `/playlists?ids=`                                   | `readonly AppleMusicPlaylistResource[]`                    | 6 h                      |
| `getPlaylistTracks(id, options?)`    | `/playlists/{id}` with `tracks`, then `tracks.next` | `AppleMusicTrackList`                                      | 6 h                      |
| `getMusicVideo(id, options?)`        | `/music-videos/{id}`                                | `AppleMusicMusicVideoResource \| null`                     | 24 h                     |
| `getMusicVideos(ids, options?)`      | `/music-videos?ids=`                                | `readonly AppleMusicMusicVideoResource[]`                  | 24 h                     |
| `getGenres(options?)`                | `/genres`                                           | `readonly AppleMusicGenreResource[]`                       | 24 h                     |
| `getStorefront(id?, options?)`       | `/v1/storefronts/{id}`                              | `AppleMusicStorefrontResource \| null`                     | 24 h                     |
| `listStorefronts(options?)`          | `/v1/storefronts`                                   | `readonly AppleMusicStorefrontResource[]`                  | 24 h                     |
| `getSongPreview(id, options?)`       | `/songs/{id}`                                       | `AppleMusicPreview \| null`                                | 24 h                     |
| `getMusicVideoPreview(id, options?)` | `/music-videos/{id}`                                | `AppleMusicPreview \| null`                                | 24 h                     |
| `request<T>(path, options?)`         | any GET                                             | the parsed document                                        | not cached               |

Endpoints are relative to `/v1/catalog/{storefront}` except the two storefront routes, which depend
on the language but on no storefront (their options take no `storefront`; the `id` of
`getStorefront` defaults to the client's storefront). Playlist ids are strings of the form `pl.…`.

The options type of each method: `AppleMusicSearchOptions` (`search`),
`AppleMusicSuggestionsOptions` (`searchSuggestions`), `AppleMusicChartsOptions` (`getCharts`),
`AppleMusicArtistOptions` (`getArtist`), `AppleMusicArtistBatchOptions` (`getArtists`),
`AppleMusicCollectOptions` (`getArtistView`), `AppleMusicArtistRelationshipOptions`
(`getArtistAlbums`, `getArtistMusicVideos`), `AppleMusicAlbumOptions`, `AppleMusicSongOptions`,
`AppleMusicPlaylistOptions` and `AppleMusicMusicVideoOptions` (the single-resource methods, and
joined with `AppleMusicBatchOptions` on their multi-id forms), `AppleMusicTracksOptions`
(`getAlbumTracks`, `getPlaylistTracks`), `AppleMusicRawRequestOptions` (`request`) and
`AppleMusicReadOptions` (the rest). Each extends `AppleMusicReadOptions`.

The client type is the union of one method group per resource family, each exported:
`AppleMusicSearchMethods`, `AppleMusicChartsMethods`, `AppleMusicArtistMethods`,
`AppleMusicAlbumMethods`, `AppleMusicSongMethods`, `AppleMusicPlaylistMethods`,
`AppleMusicMusicVideoMethods`, `AppleMusicGenreMethods`, `AppleMusicStorefrontMethods` and
`AppleMusicPreviewMethods`, plus `request`. A function that needs only search can take an
`AppleMusicSearchMethods`.

### Search

- `search` matches whole tokens and carries no prominence signal: a prefix ranks literal namesakes
  above the prominent artist, and a partial word finds no title. Options: `types`
  (`AppleMusicSearchType`; default: all five of `artists`, `albums`, `songs`, `playlists`,
  `music-videos`), `limit` (an integer of at least 1; Apple's default is 5), `offset` (an integer of
  at least 0). The result is an `AppleMusicSearchResults`: one `AppleMusicPage` per type, music
  videos under `musicVideos`. Album hits match album titles only and mix in singles.
- `searchSuggestions` is the ranking a type-ahead wants, partial words included. Options: `kinds`
  (default `['terms', 'topResults']`), `types`, `limit` (1 to 10; above 10 the client throws
  `RangeError` before the API would answer 400 with code 40005). `['topResults']` alone suppresses
  term completions. A suggestion is `{ kind: 'terms', searchTerm, displayTerm }` or
  `{ kind: 'topResults', content }`; `content` is the full catalog resource
  (`AppleMusicCatalogResource`), without `relationships`.
- An empty term answers the empty shape (`[]` for suggestions) without a request.
- The cache key of a search holds the typed term. Search answers are handed to the cache with
  `persist: false`: a `Cache` that honours it keeps them out of durable storage (see
  [Caching](#caching)).
- A type that was not requested or had no hits is `{ data: [] }`.

### Charts

`getCharts({ types, genre?, chart?, with?, limit?, offset? })` (`AppleMusicChartsOptions`).

- `types` is required and not empty (else `TypeError`): `songs`, `albums`, `music-videos`,
  `playlists` (`AppleMusicChartType`). There is no artist chart. The result
  (`AppleMusicChartResults`) holds a list of `AppleMusicChart` (`{ chart, name?, data, next? }`)
  per type, music videos under `musicVideos`. A chart bucket without its id is dropped.
- `genre` is a genre **id**, not a name, from `getGenres` of the **same** storefront; see
  [Genres](#genres).
- `chart`: the default is Apple's own, `most-played`: popularity without momentum. Old hits stay in
  the top rows, and a song's `releaseDate` is the only recency signal in the answer. Observed
  against the live API: `daily-global-top` returns the same rows as `most-played`.
- `limit`: rows per chart; Apple's default is 20. Observed against the live API, above what Apple's
  documentation states: song and album charts answer up to 200; a chart narrowed by `genre` is
  stable up to 100 and answers an intermittent 500 at 200.
- `with`: chart families added to the answer, each a field of the result only when named:
  `dailyGlobalTopCharts` ("Top 100: country" playlists) and `cityCharts` ("Top 25: city"
  playlists). Default: neither. Per Apple documentation.
- The requests the API refuses with 400, thrown as `AppleMusicError`: `types=artists`,
  `chart=most-recent`, and a `genre` the storefront does not carry.
- `include` is ignored by this endpoint: for the performers or albums of chart songs, pass their
  ids to `getSongs`. Album charts mix in singles.
- An answer in which every requested type is empty is returned but not stored: a top-N without
  rows is a partial answer, not a state of the chart.

### Genres

`getGenres()` returns the storefront's genre list, the root node "Music" included
(`APPLE_MUSIC_ROOT_GENRE_ID`, `'34'`). An empty list is returned but not stored.

A genre id means the same genre in every storefront; the **set** differs: a storefront adds its
regional genres and lacks others, and `getCharts({ genre })` answers 400 for an id the request's
storefront does not carry. A genre menu with one storefront's names over another storefront's
charts therefore needs both lists:

```ts
import { APPLE_MUSIC_ROOT_GENRE_ID, createAppleMusicClient } from 'music-api-toolkit/apple-music';

const appleMusic = createAppleMusicClient({
  token: 'YOUR_APPLE_MUSIC_DEVELOPER_TOKEN',
  storefront: 'de',
});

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
  maps each name to the resource it lists, `AppleMusicArtistViewItem<V>` picks one). Each view
  inside `views` (`AppleMusicArtistViews`) is an `AppleMusicArtistViewBucket`
  (`{ data, next?, href?, attributes?: { title? } }`, the title localised) whose entries are nested,
  hence unchecked; `getArtistView(id, view)` returns one view as its own paged route with checked
  entries. A view name the client does not know (an inherited name such as `toString` included)
  throws `TypeError`.
- `getArtists` has no `views` option on purpose: the multi-id endpoint does not reliably fill the
  views. Views need one `getArtist` per artist.
- `full-albums` and `singles` are editorial: one representative edition per era, not the
  discography. `getArtistAlbums` is the raw relationship: every edition, roughly ten times the
  `full-albums` view. Use it with `sort: '-releaseDate'` for "newest releases", and sort
  client-side as well; use the views for "their albums".
- `sort` is undocumented by Apple but honoured on `albums` and `music-videos`.
- A 404 of `getArtistView`, `getArtistAlbums` or `getArtistMusicVideos` never throws, and the two
  kinds can be told apart. An artist without entries (an ok answer without entries, or a 404 with
  code 40403) answers `{ data: [] }`, stored like any page. An artist id the storefront does not
  carry (any other 404) answers `{ data: [], missing: true }`, stored for `ttl.notFoundMs` only.
  These methods resolve with an `AppleMusicRelationshipPage`; `missing` is absent on every other
  page.

### Songs, albums, playlists, music videos

- `include: ['artists']` on songs is the authoritative performer source: one relationship entry
  per real performer, in credit order. `attributes.artistName` is a flattened credit string; no
  string rule separates a collaboration from a band whose name contains a comma or `&`. An artist
  Apple parks in the track title ("… (feat. X)") has no entry.
- `include: ['albums']` on songs is the reliable song → album bridge. Songs inside artist views and
  charts carry no album relationship; `appleMusicAlbumIdFromSongUrl` reads the id from the page
  URL.
- The `tracks` of an album or playlist mix songs and music videos in one array, told apart by
  `type`. A music video's preview is a video file: check `isAppleMusicMusicVideoTrack` before
  handing an entry to an audio player.
- `relationships.tracks.data` on an album or playlist holds nested, unchecked entries
  (`AppleMusicNested<AppleMusicTrackResource>`). `getAlbumTracks(id)` and `getPlaylistTracks(id)`
  return the same entries checked (a name, a `type`; an entry whose type is neither `songs` nor
  `music-videos` is dropped) as an `AppleMusicTrackList`: `{ data, truncated, next? }`, and
  `{ data: [], truncated: false, missing: true }` for an id the storefront does not carry.
- Both return the list whole: a `next` on the `tracks` relationship is followed, up to `maxPages`
  pages (`AppleMusicTracksOptions`; default `APPLE_MUSIC_DEFAULT_TRACK_PAGES`, 10, the page inside
  the album or playlist answer included; an integer from 1 to `APPLE_MUSIC_MAX_PAGES`, 100, else
  `RangeError` before any request). `truncated` is `true` whenever the list is not known to be
  whole, and `next` is then Apple's href for the first page that was not read: the cap cut the
  list, a page came back empty, a follow-up page answered 404, or the walk refused the `next` (see
  [Batching and paging](#batching-and-paging)). Otherwise `truncated` is `false` and there is no
  `next`.
- Entries are returned as the pages list them: a song a playlist holds twice appears twice.
- `include` on albums is sent exactly as listed: name `tracks` rather than relying on Apple's
  defaults.
- The first page of `getAlbumTracks(id)` shares the cache entry of
  `getAlbum(id, { include: ['tracks'] })`, and that of `getPlaylistTracks(id)` the entry of
  `getPlaylist(id, { include: ['tracks'] })`; every followed page is a cache entry of its own.
- Label, ℗ line and composer of a music video come with `include: ['albums', 'songs']`.
- Albums, songs, playlists and music videos may carry `playParams` (`AppleMusicPlayParameters`,
  absent when the item is not playable in this storefront); albums, songs and music videos
  `isAppleDigitalMaster`, and songs, albums and music videos `artistUrl`, the artist's page on
  Apple Music. All three are per Apple documentation.

### Previews

`getSongPreview` and `getMusicVideoPreview` return an `AppleMusicPreview`,
`{ id, type, url, hlsUrl?, appleMusicUrl?, name, artistName, artwork? }`, or `null` when the item
is unknown or has no preview in this storefront. `url` is 30 seconds of audio for a song and the
video preview file for a music video (`hlsUrl` when Apple supplies a stream). `appleMusicUrl` is
the item's page on Apple Music, the link Apple's App Review Guidelines ask for beside a preview (see
[Terms](#terms)). The two methods share the cache entries of `getSong(id)` and
`getMusicVideo(id)`.

### The escape hatch

`request<T>(path, { query, ...options })` sends any GET through the same pipeline (token, queue,
throttle, repeats, 401 renewal, errors) and resolves with the parsed document untouched. `T` is an
unchecked cast: the escape hatch knows no route's shape.

- `path` is what follows the storefront (`'/albums/123'`), a `next` href exactly as Apple returned
  it, or a route outside the catalog written from the API root (`'/v1/storefronts'`): a path that
  starts with `/v1/` is never appended to the storefront. A `next` href that names another
  storefront than the request's throws `TypeError`. An absolute URL is accepted only when it
  starts with the client's `baseUrl`; any other one, and a path with a `.` or `..` segment, throws
  `TypeError` before a request. Segments are read as a URL parser reads them: `\` separates like
  `/`, and white space or control characters around the dots do not hide them.
- `query` (`Record<string, AppleMusicQueryValue>`; a list is joined with commas) is added to what
  the path carries; a name given there wins over the same name in the path. The exception is the
  language: set it through `language`, not through `query.l`, which is used only when neither the
  call nor the client names a language.
- It is not cached unless you pass `cache: { ttlMs }`, and then under an entry of its own: it never
  reads what a typed method stored for the same route (a stored miss, an empty page standing in for
  a 404), and the typed methods do not read its entries.
- Every non-ok answer throws, a 404 included; `isAppleMusicEmptyRelationship(error)` recognises
  Apple's spelling of an empty relationship (404 with code 40403).

## Batching and paging

The multi-id methods split the ids into requests and return the resources in the caller's order
(first occurrence), without the ids Apple did not return.

| Resource       | Apple's cap per request (`APPLE_MUSIC_ID_CAPS`) | Default chunk (`APPLE_MUSIC_DEFAULT_CHUNK_SIZES`) |
| -------------- | ----------------------------------------------- | ------------------------------------------------- |
| `songs`        | 300                                             | 100                                               |
| `albums`       | 100                                             | 100                                               |
| `music-videos` | 100                                             | 100                                               |
| `artists`      | 50                                              | 50                                                |
| `playlists`    | 50                                              | 25                                                |

The resource names are the `AppleMusicBatchResource` union. Above the cap the API answers 400 with
code 40010, whose message names the cap. The caps were observed against the live API in one
storefront; the default chunks for songs and artists are figures in production use, the one for
playlists stays at 25 until a larger figure is. `chunkSize` (`AppleMusicBatchOptions`) overrides the default per call; a value above the
cap throws `RangeError` before any request. Songs sit below their cap on purpose: with `include`, a
300-song answer is very large. An id that contains a comma throws `TypeError`.

An id the client already holds fresh (under its own by-id entry, or inside a stored id-list answer
read with the same options) is answered without a request, and `getSong(a)` after
`getSongs([a, b])` costs none. Where both hold it the newer one answers, so what a `refresh`
through either method returned is what the next read of both returns; a 404 a refresh of the single
id brought counts as well, for as long as it is remembered (`ttl.notFoundMs`). An id that a refreshed
list lacks is still answered from an older entry that holds it, its own or another id list's, while
that is fresh. The remaining ids are de-duplicated and sorted before they are cut
into chunks, so the cache entries do not depend on the caller's order; because only the missing
ids are asked for, the chunks (and their cache keys) of a call can differ from those of the full
id set. The chunks go out in parallel, bounded by `concurrency`, and keep the call's place in the
queue. If one chunk fails, the whole call rejects; the chunks that succeeded stay cached. An entry
under an id that was not asked for is left out. An id Apple did not return is asked for again by the
next call; a request answered without any entry is remembered for `ttl.notFoundMs`, like the 404 of a
single resource.

Paged methods (`getArtistView`, `getArtistAlbums`, `getArtistMusicVideos`) take `limit`, `offset`
(`AppleMusicPageOptions`) and `maxPages` (`AppleMusicCollectOptions`) and resolve with an
`AppleMusicRelationshipPage`, `{ data, next?, missing? }`. `limit` is an integer of at least 1;
its default and ceiling are Apple's and differ per route, and a value above the route's ceiling
answers 400. `offset` is an integer of at least 0, default 0. `maxPages` defaults to 1, the first
page only: a catalog anomaly must not turn one call into an unbounded crawl. It is an integer from 1
to `APPLE_MUSIC_MAX_PAGES` (100). A `limit`, `offset` or `maxPages` out of range throws `RangeError`
before any request.

Following a `next` stops

- at a missing `next` and at an empty page;
- at a `next` that was already followed (a page pointing to itself, a cycle);
- at a `next` that is not a path under `/v1/` of the client's own host: the developer token is
  never sent anywhere else;
- at a `next` that names another storefront than the request's;
- at a follow-up page that answers 404.

The returned page carries the `next` href that was not followed (or whose page was not found), if
any; a refused or missing page is logged at `warn`. Entries are returned as the pages list them,
repeats included. Each page is a cache entry of its own, and every page carries the call's ticket.
A follow-up request carries every query parameter of the first one that Apple's `next` does not
name itself (`limit`, `sort`, `include`, `extend`, the language); `offset` always comes from
`next`. A comma in a query value is sent literally, as the list separator Apple's parameters use.

## Behaviour and the provider rule behind it

**The rate limit is undocumented.** Apple publishes no figure for the catalog API; an HTTP 429 is
the only signal. The client sends at most `concurrency` (6) requests at once, per client: two
clients do not share the budget.

**A throttle answer (429 or 503) pauses every request of the client**, queued and new, not only the
one that received it: it says the client is too fast. The pause is the answer's `Retry-After` (at
most 300,000 ms), or without a usable one `retry.baseDelayMs`, doubling with every further throttle
answer of the client up to 60,000 ms (answers to requests that were on the wire together count
once), without jitter, and back to `baseDelayMs` after the first answer that is not a throttle
answer. A later, shorter `Retry-After` never shortens a pause in force. The first answer of a pause
logs one `warn` line, `apple-music: throttled, every request of the client paused`, with `status`,
`path` and `pauseMs`. A 429 or 503 pauses the client whether `retryStatuses` lists it or not;
listed, the request that received it is repeated after the pause while `attempts` are left.

**A pause longer than `retry.maxDelayMs`** (10,000 ms by default) is not waited out under
`onLongRetryAfter: 'fail'` (the default): a request sent earlier than the server asked is one more
request it has said it will refuse.

- The request that received it fails at once with its `retryAfterMs`: an
  `AppleMusicRateLimitError` for a 429, an `AppleMusicError` with `status` 503 for a 503.
- Every request queued or made while that pause is in force rejects unsent with an
  `AppleMusicRateLimitError`: `status` is the status that started the pause, `retryAfterMs` what is
  left of it, the message `apple-music: not sent, every request is paused after HTTP <status> on
<path>`.
- An unnamed pause that doubles past `maxDelayMs` has the same effect: a server that keeps
  declining turns the queue into refusals instead of a request per waiter.

`onLongRetryAfter: 'clamp'` cuts every pause (the doubled one included) to `maxDelayMs`, waits it
out and repeats the throttled request while attempts are left, for a caller that would rather spend
an attempt than show a failure; the last failure still carries the `retryAfterMs` Apple named.

**Other repeated statuses** (500, 502, 504 by default) back off that request alone:
`baseDelayMs` doubling per attempt up to `maxDelayMs`, plus a random `0..jitterMs`, so requests
that failed together do not come back together. A `Retry-After` on such an answer is honoured; one
above `maxDelayMs` fails the request under `'fail'`. The request's slot is given back during a
back-off, and the repeat queues again in its call's place. A timeout, a network failure and a 401
are never repeated.

**401.** Expired or revoked: a pause cannot fix it. The client asks `getToken` once for a different
token and repeats the request with it, outside the retry budget.

**Stalls.** After `stallBreaker.failures` (2) requests in a row that were sent and timed out or lost
their connection, every request is refused with `StalledError` (nothing sent) for
`stallBreaker.cooldownMs` (10,000 ms): what is queued behind a stalled host fails at once instead
of a timeout apart. Then requests are sent again, and the first one that stalls opens it again. On
a flaky link two timeouts in a row may trip it while the host is fine; `stallBreaker: false`
switches it off.

**Time.** `timeoutMs` is per attempt and starts when the request is sent. The time a request waits
for a slot or a pause is bounded by `maxQueueMs` (none by default); past it the request rejects
with `TimeoutError` with `queued: true`, unsent. Every request of a call has its own bound (each
page, each chunk, each repeat); a read that joins a request already under way shares that request
and its bound.

**404.** On a single resource it is the answer `null`, stored for 10 minutes (`ttl.notFoundMs`): a
pre-release id appears later. On a relationship or view route, code 40403 is an empty page with the
route's own lifetime, and any other 404 is an empty page flagged `missing: true`, stored for
`ttl.notFoundMs`. On a multi-id route, on search, on charts and on `request()` a 404 throws.

**Stale answers.** With the default `staleOnError: 'never'` a failure always throws, with or
without `refresh`: an old answer handed out in its place cannot be told from a fresh one. A failed
`refresh` leaves the stored answer in place for later reads inside its lifetime. `'reads'` answers
a failed read without `refresh` from the stored copy, `'reads-and-refresh'` a failed `refresh` too:
at most `ttl.maxStaleMs` old (24 hours by default), never after a 401 or 403, never from a stored
miss or an empty list, never for a search or suggestions past their stored lifetime (they are not
kept for it), never for a read that is not cached (`cache: false`, a lifetime of 0,
`request` without `cache: { ttlMs }`), and each time reported to `onStale`. The event is core's
`StaleAnswerEvent`: `provider` is `'apple-music'`, `kind` the resource family of the read
(`songs`, `albums` with an album's track pages, `artists` with an artist's relationship and view
pages, `playlists` with a playlist's track pages, `music-videos`, `charts`, `search` with
suggestions, `genres`, `storefronts`, and `request` for the escape hatch; an open list, a release
may add a kind), plus `key`, `ageMs` and `error`. The setting is the package-wide one:
[the `staleOnError` rule](core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy).

## Caching

`APPLE_MUSIC_DEFAULT_TTL` (`AppleMusicTtlConfig`), overridable field by field through `ttl`. Each
value is a finite number of milliseconds of at least 0, where 0 means fetched and never stored:

| Field                  | Default | Covers                                                                                                                                                                        |
| ---------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `searchMs`             | 60 s    | `/search` and `/search/suggestions`                                                                                                                                           |
| `chartsMs`             | 30 min  |                                                                                                                                                                               |
| `artistMs`             | 6 h     | An artist without views                                                                                                                                                       |
| `artistViewsMs`        | 30 min  | A single artist with views (latest release, top songs)                                                                                                                        |
| `artistRelationshipMs` | 3 h     | An artist's relationship and view pages                                                                                                                                       |
| `albumMs`              | 6 h     | Albums, `getAlbumTracks`                                                                                                                                                      |
| `songMs`               | 24 h    | Songs, `getSongPreview`                                                                                                                                                       |
| `musicVideoMs`         | 24 h    | Music videos, `getMusicVideoPreview`                                                                                                                                          |
| `playlistMs`           | 6 h     | Playlists, `getPlaylistTracks`                                                                                                                                                |
| `genresMs`             | 24 h    |                                                                                                                                                                               |
| `storefrontsMs`        | 24 h    |                                                                                                                                                                               |
| `notFoundMs`           | 10 min  | A stored miss: a single resource that answered 404, an id-list request answered without any entry, and a relationship or view route that answered a 404 other than code 40403 |
| `maxStaleMs`           | 24 h    | No lifetime: how old a stored copy may be to answer a failed read under `staleOnError`. `0`: never                                                                            |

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

No default is above 24 hours: catalog content is not held longer unless you say so; these lifetimes
are the library's own choice, not figures from Apple's terms. A stored miss lives
`min(ttl.notFoundMs, the answer's lifetime)`. Not stored are: an error, an ok answer without its
document (`ParseError`), a chart answer in which every requested type is empty, an empty genre list
and an empty storefront list.

A per-call `cache: { ttlMs }` is this call's lifetime for the read as well as for the write: a
stored answer older than `ttlMs` is fetched again, whatever lifetime it was stored with, and the
answer (a miss included) is stored for `ttlMs`. `0` always fetches and stores nothing; what was
stored before stays.

The default cache is a memory cache of the client's own (core's `createMemoryCache`): at most 500
entries and 16 MiB of JSON text (`DEFAULT_MEMORY_CACHE_MAX_BYTES`), and an entry is dropped once it
is past its lifetime and older than `ttl.maxStaleMs`. `cache: false` in the configuration stores
nothing, and requests in flight are still shared; `cache: false` on a call bypasses both.

Concurrent calls for the same answer share one request, whatever their priorities: a call that
outranks a request still waiting in the queue joins it and moves it up to its own place. While a
`refresh` of an answer that is still inside its lifetime is under way, a call without `refresh` is
answered from the stored copy instead of waiting. Results read back from a cache are deep-frozen
like every other result.

Keys have the shape `apple-music:catalog:v1:<storefront>:<language>:<path>?<query>` for the typed
methods and `apple-music:raw:v1:…` for `request()`, with `-` where a route has no storefront or a
call no language; the shape is not public API. The token is never part of a key. The keys of
`search` and `searchSuggestions` hold what a user typed, and those reads are passed with
`persist: false`: a persistent `Cache` that ignores the flag writes search terms to storage. With an
injected `Cache`, the `apple-music:` prefix is what tells this client's entries from others in the
same store.

## Helpers

- `appleMusicArtworkUrl(artwork, size)`: Fills an artwork template: `{w}`, `{h}` and, where a
  template has them, `{c}` and `{f}`. Takes an `AppleMusicArtwork` or the template string. A number
  is a square; `{ width, height?, format?, crop? }` (`AppleMusicArtworkSize`) names the rest.
  `undefined` for a missing template. Ask for the size of the slot in device pixels.
- `flattenAppleMusicSong(song)`: A checked song (`AppleMusicSongResource`) as one flat record
  (`AppleMusicSongSummary`): performers from the relationship, album id with URL fallback, a missing
  duration stays `undefined`.
- `appleMusicPreviewOf(resource)`: The first usable preview (`AppleMusicPreviewAsset`) of a song or
  music video, or `undefined`. Takes a nested entry as well. On a music video it is a video file.
- `isAppleMusicMusicVideoTrack(track)`: Whether an entry of a mixed `tracks` array is a music video.
  Takes a nested entry as well.
- `appleMusicAlbumIdFromSongUrl(url)`: The album id inside a song's page URL
  (`…/album/<slug>/<albumId>?i=<songId>`), or `undefined`.
- `parseAppleMusicReleaseDate(value)`: `'2026'`, `'2026-03'`, `'2026-03-14'` as
  `{ year, month?, day? }`, else `null`.
- `appleMusicEditorialText(html)`: Plain text from editorial notes and playlist descriptions, which
  carry inline HTML and entities: `<br>` and paragraph ends become line breaks, other tags are
  dropped, entities decoded; `null` when nothing is left. **Not HTML-safe**: escape it before
  putting it into markup.
- `isAppleMusicError(error)`: Whether an error is an `AppleMusicError` or an
  `AppleMusicRateLimitError`.
- `isAppleMusicRateLimitError(error)`: Whether an error is an `AppleMusicRateLimitError`.
- `isAppleMusicEmptyRelationship(error)`: Whether an error is an `AppleMusicError` with status 404
  and code 40403 ("No related resources"), for callers of `request()`.
- `APPLE_MUSIC_ROOT_GENRE_ID`: `'34'`: the root node "Music", which `/genres` lists alongside the
  real genres.

`appleMusicArtworkUrl` details: `format` defaults to `'jpg'` (`'jpg'`, `'png'`, `'webp'`) and `crop`
to `'bb'`, the code Apple's own templates carry in that place (the image fitted into the box,
uncropped); other crop codes are not documented by Apple. Sizes are rounded up to whole pixels and
nothing is clamped to the artwork's native size; a template without placeholders is returned
unchanged. A size below 1 or not finite throws `RangeError`; an unknown size option, a `format`
other than the three and a `crop` that is not letters and digits throw `TypeError`.

`appleMusicEditorialText` gives back `<`, `>` and `&` from decoded entities (`&lt;b&gt;` becomes
`<b>`), and a `<` that opens no tag (`1 < 2`) stays as text.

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

const songs = await appleMusic.getSongs(['1000000101', '1000000102'], {
  include: ['artists', 'albums'],
});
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

- A release date is a calendar day, not an instant. `new Date('2026-01-01')` is UTC midnight, which
  west of UTC is still the previous year. Compare the parts.
- `durationInMillis` and `previews` can be absent (pre-release, not yet ingested, not in this
  storefront).
- `isSingle` is unreliable alone: one- and two-track releases are uploaded with `false`.
- `editorialNotes` on artists is sparse: not a usable biography source.
- `extend: ['editorialArtwork']` and `['editorialVideo']` need a Music User Token: with a developer
  token they answer 400 or are silently ignored.

## Errors

`ConfigError`, `HttpError`, `RateLimitError`, `TimeoutError`, `NetworkError`, `ParseError` and
`StalledError` are core's classes, exported from the root entry and from `music-api-toolkit/core`;
see [core](core.md). `AppleMusicError` and `AppleMusicRateLimitError` are this module's. Test with
the guards (`isAppleMusicError`, `isAppleMusicRateLimitError`, core's `isRateLimitError`,
`isTimeoutError`, …): they hold for an error from either build of the package (ESM or CommonJS),
where `instanceof` holds within one copy only.

```ts
import { isRateLimitError, isStalledError, isTimeoutError } from 'music-api-toolkit';
import { isAppleMusicError } from 'music-api-toolkit/apple-music';

function describe(error: unknown): string {
  if (isRateLimitError(error)) return `throttled, retry after ${error.retryAfterMs ?? '?'} ms`;
  if (isAppleMusicError(error)) {
    return `Apple answered ${error.status} (${error.code ?? 'no code'}) on ${error.path}`;
  }
  if (isTimeoutError(error)) return error.queued ? 'waited too long for a turn' : 'no answer in time';
  if (isStalledError(error)) return 'the host stalled; not sent';
  return 'failed';
}
console.log(describe(new Error('example')));
```

- `ConfigError`: An invalid configuration, thrown by `createAppleMusicClient`; a `getToken` that
  resolves with no token; `signAppleMusicDeveloperToken` where WebCrypto is missing.
- `TypeError`, `RangeError`: Invalid arguments of a call, before any request: storefront, language
  tag, id, `priority`, `ticket`, an unknown artist view, empty chart `types`, a path, absolute URL
  or `next` href, an unknown artwork size option (`TypeError`); `chunkSize`, suggestion `limit`,
  `limit`/`offset`, `maxPages`, `maxQueueMs`, a per-call `cache.ttlMs` that is negative or not
  finite, an artwork size (`RangeError`). A call that returns without a request (an empty search
  term, an empty id list) may skip the checks of the options it never uses.
- `AppleMusicError`: A non-ok catalog response left after the repeats, other than a 429, a 503
  included. Extends `HttpError`; adds `path`, `storefront`, `title`, `detail`; `code` is Apple's
  (`40403`, `40010`, `40005`, …).
- `AppleMusicRateLimitError`: A final 429, a 429 whose pause is above `retry.maxDelayMs`, or a
  request refused unsent while such a pause is in force. Extends core's `RateLimitError`
  (`retryAfterMs` is set when the answer named a usable `Retry-After`, and always on a request refused
  unsent) and carries the same fields as `AppleMusicError`. It is not an
  `AppleMusicError`: a class has one parent. `isAppleMusicError(error)` is true for both.
- `TimeoutError`: No answer within `timeoutMs`; `queued: true` when the request waited longer than
  `maxQueueMs` for its turn and was not sent; also a `getToken` call past `tokenTimeoutMs`.
- `StalledError`: The stall breaker is open: the request was not sent (`retryAfterMs` is what is
  left of the cooldown).
- `NetworkError`: A failed connection.
- `ParseError`: An ok answer that is not JSON, or one without the member its route promises.

Both classes of this module carry `provider: 'apple-music'`. The `AppleMusicErrorOptions` fields
are `status` (for a request refused unsent, the status that started the pause), `url` (stored
redacted to origin and path), `path`, `storefront`, `code`, `title` and `detail` (from the first
entry of the body's `errors[]`, each cut to 200 characters by the client) and `retryAfterMs`.

The token is not put into a message, a field or a log line on purpose. What a response body quotes
of it (in `code`, `title`, `detail`) is replaced with `[redacted]` in the spellings core's
`redactText` finds: as sent, percent-encoded or base64-encoded, and after `Authorization:`,
`Bearer ` or `token=`. Another letter case or a cut-off piece of a token is not recognised; see
[core](core.md) for the limits. Messages and log lines carry the path without its query, so a
search term does not reach them. `path` is the path without its query as well, and `storefront` is
empty for the storefront-less routes.

## Known limitations

- `getAlbumTracks` and `getPlaylistTracks` read 10 pages at most by default; a longer list comes
  back with `truncated: true`. Raise `maxPages` (up to `APPLE_MUSIC_MAX_PAGES`, 100), or go on from
  `next` with `request()`.
- `signAppleMusicDeveloperToken` checks `teamId` and `keyId` for their form (ten upper-case letters
  and digits), not against your account.
- The `limit` of 25 on `/search` and the per-route ceilings of a page's `limit` are not enforced
  client-side; a value above them answers 400.
- No public cancellation: a call cannot be aborted once made; `maxQueueMs` bounds its wait.
- The pacing is per client instance: two clients, or two processes, do not share a pause or a
  queue.

## Unverified against the live API

These parts are typed and implemented from Apple's documentation and were not checked against a
live response. They are marked "Per Apple documentation" in the type declarations.

- The `/v1/storefronts` endpoints and the storefront attributes.
- The artist views `appears-on-albums`, `compilation-albums`, `live-albums`, `featured-albums`.
- The maximum `limit` of 25 on `/search`.
- The attributes `isrc` (songs, music videos), `upc`, `isComplete`, `playlistType`, the music video
  `trackNumber`, `playParams`, `isAppleDigitalMaster`, `artistUrl`, artwork `bgColor` and
  `textColor1`–`textColor4`, editorial notes `name` and `tagline`, and the artwork of a preview
  asset.
- The relationship names: songs `genres`, `composers`, `music-videos`; albums `genres`,
  `record-labels`; every artist `include` value; playlists `curator`; music videos `artists`,
  `genres`.
- The chart option `with` (`dailyGlobalTopCharts`, `cityCharts`).
- The `origin` claim of a developer token and the lifetime ceiling of 15,777,000 seconds.
- The ids Apple accepts in one request (`APPLE_MUSIC_ID_CAPS`): observed in one storefront, not
  checked against Apple's current reference. Should a cap be lower elsewhere, a default chunk
  answers 400 (40010); pass a smaller `chunkSize`.
- Whether the API ever answers an id with an entry under another id (such an entry is left out).
- Whether a `next` href keeps `sort` (it is sent again with every follow-up page either way).
- That a long album or playlist pages its included `tracks` relationship with a `next` href on
  `relationships.tracks`, in the form of every other `next`: what `getAlbumTracks` and
  `getPlaylistTracks` follow.
- That 503 is a throttle answer of this API in the same sense as 429 (the client pauses on both).

## Terms

As read on 2026-12-09 from the documents linked below. This is a summary, not legal advice, and
nothing here says that a particular use is permitted. The documents are the
[Apple Developer Program License Agreement](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/)
(sections 2.6, 2.8 and 3.3.6(D)), the
[Apple Music Identity Guidelines](https://marketing.services.apple/apple-music-identity-guidelines),
[Apple's guidelines for using its trademarks](https://www.apple.com/legal/intellectual-property/guidelinesfor3rdparties.html)
and Apple's App Review Guidelines (sections 5.2.5 and 4.5.2).

- This library ships no key and no token: every user brings their own and is bound by Apple's
  terms. Never commit or share a `.p8` key or a token.
- 3.3.6(D): "You agree not to call the MusicKit APIs or use MusicKit JS (or otherwise attempt to
  gain information through the MusicKit APIs or MusicKit JS) for purposes unrelated to facilitating
  access to Your end users' Apple Music subscriptions."
- The same section rules out requiring payment for, or indirectly monetising, access to Apple Music,
  and downloading, uploading or modifying MusicKit content, and it requires following the Apple
  Music Identity Guidelines.
- Also 3.3.6(D): "album art and music-related text from the MusicKit API may not be used separately
  from music playback or managing playlists".
- The App Review Guidelines (5.2.5, 4.5.2): previews need a link to the item on Apple Music; cover
  art and metadata only in connection with playback or playlists, not in marketing. This library
  returns that link as `appleMusicUrl` of a preview (`attributes.url` of a resource); showing it is
  your app's part.
- 2.8: access Apple Services "only through the mechanisms provided by Apple for such access and only
  for use on Apple-branded products"; do not share access mechanisms (keys, tokens) with third
  parties; no substitute or similar service.
- 2.6: no harvesting of data.
- A developer token's `exp` is at most 15,777,000 seconds after its `iat`. Sign on a server or at
  build time.
- The rate limit is undocumented; HTTP 429 is the signal. This library sends at most 6 requests at
  once by default, pauses every request of the client after a 429 and repeats a request a bounded
  number of times.
- The MIT licence covers the code of this library, not the data the API returns.

This library is unofficial: it is not affiliated with, endorsed or sponsored by Apple Inc. Apple and
Apple Music are trademarks of Apple Inc., registered in the U.S. and other countries. Other names
are trademarks of their respective owners.

## Exports

Everything `music-api-toolkit/apple-music` exports; the root entry re-exports the same names. The
error base classes, the guards of core, `Cache`, `FetchLike`, `Logger`, `RequestPriority`,
`QueueTicket`, `StaleAnswerEvent`, `StaleOnError` and `StallBreakerOptions` are exports of
[`music-api-toolkit/core`](core.md) (and of the root entry), not of this module.

### Factory

- `createAppleMusicClient`: creates a client from an `AppleMusicClientConfig`; throws `ConfigError`
  for an invalid one.

### Client type

- `AppleMusicClient`: the object the factory returns; every method of the [Methods](#methods) table
  plus `request`.
- `AppleMusicSearchMethods`, `AppleMusicChartsMethods`, `AppleMusicArtistMethods`, `AppleMusicAlbumMethods`, `AppleMusicSongMethods`, `AppleMusicPlaylistMethods`, `AppleMusicMusicVideoMethods`, `AppleMusicGenreMethods`, `AppleMusicStorefrontMethods`, `AppleMusicPreviewMethods`: the
  method groups `AppleMusicClient` is built from, one per resource family.

### Config and option types

- `AppleMusicClientConfig`: the factory's configuration: `AppleMusicClientBaseConfig` plus exactly
  one of `token` and `getToken` (with `tokenFreshness`).
- `AppleMusicClientBaseConfig`: every configuration field besides the token source.
- `AppleMusicTtlConfig`: the lifetime per resource family, in milliseconds, and `maxStaleMs`.
- `AppleMusicRetryConfig`: `attempts`, `retryStatuses`, `baseDelayMs`, `maxDelayMs`,
  `onLongRetryAfter`, `jitterMs`.
- `AppleMusicTokenRequest`: what `getToken` receives: `reason`
  (`'initial' | 'expiring' | 'recheck' | 'unauthorized'`) and, after a 401, `rejectedToken`.
- `AppleMusicUnauthorizedEvent`: what `onUnauthorized` receives: `rejectedToken`, `path`, `renewed`.
- `AppleMusicReadOptions`: the per-call options every method accepts: `storefront`, `language`,
  `priority`, `refresh`, `cache`, `ticket`, `maxQueueMs`.
- `AppleMusicPageOptions`: `limit` (an integer of at least 1; default and ceiling per route) and
  `offset` (an integer of at least 0; default 0).
- `AppleMusicCollectOptions`: `AppleMusicReadOptions` and `AppleMusicPageOptions` plus `maxPages`,
  for the paged artist routes.
- `AppleMusicBatchOptions`: `chunkSize` of a multi-id method.
- `AppleMusicBatchResource`: the resources that can be fetched by a list of ids.
- `AppleMusicSearchOptions`, `AppleMusicSearchType`: options of `search`; the five searchable
  resource types.
- `AppleMusicSuggestionsOptions`: options of `searchSuggestions`: `kinds`, `types`, `limit`.
- `AppleMusicChartsOptions`, `AppleMusicChartType`: options of `getCharts` (`types`, `genre`,
  `chart`, `limit`, `offset`, `with`); the four chart types.
- `AppleMusicArtistOptions`: options of `getArtist`: `views`, `include`, `extend`.
- `AppleMusicArtistBatchOptions`: options of `getArtists`: `include`, `extend`, `chunkSize`.
- `AppleMusicArtistRelationshipOptions`: options of `getArtistAlbums` and `getArtistMusicVideos`:
  paging plus `sort`.
- `AppleMusicArtistRelationship`: the `include` values of an artist.
- `AppleMusicAlbumOptions`, `AppleMusicAlbumRelationship`: options of `getAlbum` and `getAlbums`;
  their `include` values.
- `AppleMusicSongOptions`, `AppleMusicSongRelationship`: options of `getSong` and `getSongs`; their
  `include` values.
- `AppleMusicPlaylistOptions`, `AppleMusicPlaylistRelationship`: options of `getPlaylist` and
  `getPlaylists`; their `include` values.
- `AppleMusicMusicVideoOptions`, `AppleMusicMusicVideoRelationship`: options of `getMusicVideo` and
  `getMusicVideos`; their `include` values.
- `AppleMusicTracksOptions`: options of `getAlbumTracks` and `getPlaylistTracks`: the read options
  plus `maxPages`.
- `AppleMusicRawRequestOptions`, `AppleMusicQueryValue`: options of `request`; a value of its
  `query`.
- `AppleMusicDeveloperTokenOptions`: options of `signAppleMusicDeveloperToken`.
- `AppleMusicSubtleCrypto`: the two WebCrypto operations signing needs, declared structurally.
- `AppleMusicArtworkSize`: `{ width, height?, format?, crop? }` for `appleMusicArtworkUrl`.

### Result types

- `AppleMusicPage`: one page of a list: `{ data, next? }`.
- `AppleMusicRelationshipPage`: a page of a relationship, view or track list, plus `missing: true`
  when the resource the list belongs to answered 404.
- `AppleMusicTrackList`: an `AppleMusicRelationshipPage` of tracks plus `truncated`.
- `AppleMusicSearchResults`: one page per resource type.
- `AppleMusicSearchSuggestion`: a term completion or a top result.
- `AppleMusicChart`, `AppleMusicChartResults`: one chart (`chart`, `name?`, `data`, `next?`); the
  charts per type.
- `AppleMusicPreview`: what the two preview methods return.
- `AppleMusicSongSummary`: the flat record of `flattenAppleMusicSong`.
- `AppleMusicDeveloperTokenClaims`: what `decodeAppleMusicDeveloperToken` returns: `teamId`,
  `keyId`, `algorithm`, `issuedAtMs`, `expiresAtMs`, `origin`.

### Raw types

Wire-faithful: attribute names are Apple's, and everything except `name` is optional. Every result
type is `readonly`, nested included.

- `AppleMusicId`: an id as a caller may pass it, `string | number`.
- `AppleMusicArtistResource`, `AppleMusicArtistAttributes`: an artist and its attributes.
- `AppleMusicAlbumResource`, `AppleMusicAlbumAttributes`: an album and its attributes.
- `AppleMusicSongResource`, `AppleMusicSongAttributes`: a song and its attributes.
- `AppleMusicPlaylistResource`, `AppleMusicPlaylistAttributes`: a playlist and its attributes.
- `AppleMusicMusicVideoResource`, `AppleMusicMusicVideoAttributes`: a music video and its
  attributes.
- `AppleMusicGenreResource`: a genre: `name`, `parentId?`, `parentName?`.
- `AppleMusicStorefrontResource`: a storefront with its language tags.
- `AppleMusicTrackResource`: an entry of a `tracks` list: a song or a music video.
- `AppleMusicCatalogResource`: the union of the five searchable resources.
- `AppleMusicArtistViewName`: the names of the artist views.
- `AppleMusicArtistViewResources`: the resource each view lists, by view name.
- `AppleMusicArtistViewItem`: the resource of one view, from its name.
- `AppleMusicArtistViews`: the `views` bucket of a single-artist fetch.
- `AppleMusicArtistViewBucket`: one view inside that bucket: `data`, `next?`, `href?`,
  `attributes?.title`.
- `AppleMusicNested`: a resource as it arrives nested inside another one, unchecked.
- `AppleMusicRelated`: a relationship entry: an identifier, with `attributes` only when included.
- `AppleMusicRelationship`: a relationship: `{ data, next?, href? }`.
- `AppleMusicArtwork`: an artwork template with its native size and colour hints.
- `AppleMusicEditorialNotes`: `short`, `standard`, `name`, `tagline`, inline HTML included.
- `AppleMusicPlayParameters`: the catalog's "playable" marker, `{ id, kind }`.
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
- `appleMusicEditorialText`: plain text from editorial HTML; not HTML-safe.
- `isAppleMusicError`: whether an error is one of this module's two classes, from either build of
  the package.
- `isAppleMusicRateLimitError`: whether an error is an `AppleMusicRateLimitError`, from either build
  of the package.
- `isAppleMusicEmptyRelationship`: whether an error is the 404/40403 empty-relationship answer.

### Constants

- `APPLE_MUSIC_DEFAULT_TTL`: the default lifetimes; none above 24 hours.
- `APPLE_MUSIC_DEFAULT_RETRY`: the default retry settings: 3 attempts; 429, 500, 502, 503 and 504
  repeated; 500 ms base; 10 s ceiling; `onLongRetryAfter: 'fail'`; 500 ms jitter.
- `APPLE_MUSIC_ID_CAPS`: the ids Apple accepts in one request, per resource.
- `APPLE_MUSIC_DEFAULT_CHUNK_SIZES`: the ids per request when a call names no `chunkSize`.
- `APPLE_MUSIC_MAX_PAGES`: `100`, the most `maxPages` a call accepts.
- `APPLE_MUSIC_DEFAULT_TRACK_PAGES`: `10`, the default `maxPages` of the two track methods.
- `APPLE_MUSIC_MAX_TOKEN_LIFETIME_MS`: `15777000000`, the longest token lifetime per Apple's
  documentation, in ms.
- `APPLE_MUSIC_ROOT_GENRE_ID`: `'34'`, the root genre "Music".

### Errors

- `AppleMusicError`: a non-ok catalog response other than a 429; extends core's `HttpError`.
- `AppleMusicRateLimitError`: a final 429, a pause above the ceiling or a request refused during it;
  extends core's `RateLimitError`.
- `AppleMusicErrorOptions`: the constructor options of both classes; extends core's
  `MusicApiErrorOptions`.
