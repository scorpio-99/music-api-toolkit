# identity

```ts
import { createIdentityBridge } from 'music-api-toolkit/identity';
```

The id-first bridge. From an Apple Music artist id it finds

- the artist's **Wikidata item** (entity),
- the **MusicBrainz artist id** (MBID),
- the **Wikipedia article titles** in the language editions you ask for,
- the year the artist has been active since, and the country of origin,

by identifiers only. It never matches by name unless you opt in, so two artists who share a name
cannot end up with one biography, one popularity figure or one tour.

An artist is **bridged** when a Wikidata item carries its Apple Music artist id (statement P2850).
For a bridged artist the bridge needs Wikidata alone; for an unbridged one it can ask MusicBrainz.

The bridge sends no request of its own. It composes the [wikidata](wikidata.md) client (which
runs through the shared [wikimedia](wikimedia.md) gate) and, optionally, the
[musicbrainz](musicbrainz.md) client. It takes no `fetch` and no User-Agent: those belong to the
clients you hand it.

The names this page uses from core (errors and their guards, `Cache`, `Logger`,
`RequestPriority`, `QueueTicket`, `StaleAnswerEvent`, …) are documented in [core.md](core.md);
the root entry exports them too. `WikidataExternalIdMatch` is documented in
[wikidata.md](wikidata.md), `WikimediaApiError` in [wikimedia.md](wikimedia.md).

Contents:

- [Usage](#usage)
- [Configuration](#configuration)
- [Methods](#methods)
- [Reading a result](#reading-a-result)
- [Languages, titles and the home edition](#languages-titles-and-the-home-edition)
- [MusicBrainz modes](#musicbrainz-modes)
- [The name match](#the-name-match)
- [Same-name search results](#same-name-search-results)
- [Caching](#caching)
- [Errors](#errors)
- [Known limitations](#known-limitations)
- [Unverified against the live API](#unverified-against-the-live-api)
- [Terms](#terms)
- [Exports](#exports)

## Usage

```ts
import { createIdentityBridge } from 'music-api-toolkit/identity';
import { createMusicBrainzClient } from 'music-api-toolkit/musicbrainz';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const userAgent = { name: 'my-app', version: '1.0.0', contact: 'https://example.org/contact' };
const wikimedia = createWikimediaClient({ userAgent }); // one per process
const wikidata = createWikidataClient({ wikimedia });
const musicBrainz = createMusicBrainzClient({ userAgent });
const identity = createIdentityBridge({ wikidata, musicBrainz, languages: ['en', 'fr'] });

const result = await identity.resolveArtistLinks('1000000001', {
  musicBrainzMode: 'when-unbridged',
});

switch (result.status) {
  case 'found':
    console.log(result.links.qid, result.links.mbid, result.links.titles);
    break;
  case 'none':
    console.log('No Wikidata item is linked to this artist.');
    break;
  case 'failed':
    console.warn('No answer; try again later.', result.error);
    break;
}

if (result.stale === true) console.warn('Answered from an older stored copy.', result.error);

// The cheap path for a list or grid: titles only, never MusicBrainz.
const titles = await identity.getArticleTitles('1000000001');

// A pull-to-refresh: skip every stored answer; a failure is reported, not hidden.
const fresh = await identity.resolveArtistLinks('1000000001', { refresh: true, priority: 'high' });
console.log(titles?.titles, fresh.status);
```

## Configuration

`createIdentityBridge(config)` takes an `IdentityBridgeConfig`:

| Option              | Default                                 | Meaning                                                                                                                    |
| ------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `wikidata`          | required                                | The client from `createWikidataClient`. Every Wikimedia request of the bridge goes through it.                             |
| `musicBrainz`       | none                                    | The client from `createMusicBrainzClient`. Without it every `musicBrainzMode` but `'off'` is refused.                      |
| `cache`             | own in-memory cache                     | A `Cache`, or `false` to store nothing (concurrent identical resolves are still joined).                                   |
| `logger`            | silent                                  | A `Logger` (`{ debug, warn }`). A logger that throws or rejects never fails a lookup.                                      |
| `languages`         | `['en']`                                | Wikipedia editions whose titles a result carries, in preference order. See below.                                          |
| `homeWikiByCountry` | `IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY` | Country item → the Wikipedia edition of that country, or `false` for none.                                                 |
| `appleStorefronts`  | `IDENTITY_DEFAULT_APPLE_STOREFRONTS`    | Storefronts whose artist-URL form is asked of MusicBrainz.                                                                 |
| `ttl.linksMs`       | `604800000` (7 days)                    | Identifier results, hits and definitive misses alike, and the MusicBrainz lookups behind them.                             |
| `ttl.nameMatchMs`   | `86400000` (24 hours)                   | Name-match verdicts, each stored for the name it was reached with. Short, because a match is a guess.                      |
| `ttl.maxStaleMs`    | `2592000000` (30 days)                  | How old a stored complete result may be to answer a failed lookup as [`stale`](#stale).                                    |
| `staleOnError`      | `'reads'`                               | Which failed lookups a stored complete result answers as [`stale`](#stale): `'never'`, `'reads'` or `'reads-and-refresh'`. |
| `onStale`           | none                                    | Called with a `StaleAnswerEvent` every time a lookup is answered as [`stale`](#stale).                                     |

Details:

- **`musicBrainz`.** A value without `findArtistIdsByUrls` and `getArtistUrlRelations` is a
  `ConfigError`.
- **`languages`.** Edition subdomains such as `en`, `pt` or `zh-min-nan`. Also the label
  language order (for the origin country) and, first entry, the language of the name search. A
  non-empty array of edition codes; a repeated edition counts once.
- **`homeWikiByCountry`.** Keys are Wikidata item ids of countries, values edition codes. The
  default is a starting selection, not a complete list; pass your own table (spread the default
  to extend it) or `false`. Every edition named here is asked for in the sitelinks read.
- **`appleStorefronts`.** Two-letter lower-case codes. MusicBrainz stores an artist's Apple Music
  URL in the form of the storefront it was entered under; each entry adds one URL to the one
  batched lookup. The default is a starting selection, not every storefront.
- **`ttl`.** Every field is optional and in milliseconds. `0` is allowed: `linksMs: 0` stores
  nothing (so no stored copy can answer a failure either), `nameMatchMs: 0` stores no verdict,
  `maxStaleMs: 0` never answers a failure from a stored copy. `ttl.maxStaleMs` is also the
  oldest copy the bridge's own in-memory cache keeps (500 entries and 16 MiB at most, the least
  recently used go first).
- **`staleOnError`.** `'reads'`: a lookup without `refresh` may be answered from a stored copy.
  `'reads-and-refresh'`: a failed `refresh` too. `'never'`: no lookup is. It governs the bridge's
  own results only (see [`stale`](#stale) and
  [the `staleOnError` rule](core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy)).
- **`onStale`.** Called before the lookup resolves, with `provider: 'identity'`, `kind: 'links'`
  (for `resolveArtistLinks` and `resolveEntityLinks` alike), the cache `key`, `ageMs` (equal to
  the result's `staleAgeMs`) and the `error`. Never called under `staleOnError: 'never'`. What it
  throws or rejects with is dropped.

An invalid option throws `ConfigError` (`provider: 'identity'`) when the bridge is created: an
unknown option (at the top level or inside `ttl`, `musicbrainz` included: the option is
`musicBrainz`), a missing `wikidata` client, `null` for any option or `ttl` field, a `logger` that
is not an object, a `languages` or
`appleStorefronts` list that is empty or holds anything but edition codes or two-letter
storefront codes, a `homeWikiByCountry` entry that is not item id → edition code, a `ttl` field
that is negative or not a number, a `staleOnError` that is not one of its three values, an
`onStale` that is not a function.

`languages` and the home-edition table name editions by subdomain, and a result is keyed by the
real subdomain, so `wikipediaArticleUrl(key, title)` (from [wikipedia](wikipedia.md)) always
builds a valid URL. Two other spellings are read as the edition they mean: `be-x-old` as
`be-tarask` (the edition moved; its sitelink still carries the old name) and `nb` as `no`
(Bokmål is written at `no.wikipedia.org`). Where an edition is not named after its language, the
origin label and the name search are asked in the language code: `zh-classical` → `lzh`,
`zh-min-nan` → `nan`, `zh-yue` → `yue`, `bat-smg` → `sgs`, `fiu-vro` → `vro`, `roa-rup` → `rup`,
`no` → `nb`, `simple` → `en`. The wikidata and wikipedia modules read the same edition table
(`wikipediaEditionSubdomain` and `wikipediaEditionLanguage` in `music-api-toolkit/wikimedia`), so
one list of codes configures all three.

`ttl.linksMs` governs the bridge's entries only. The Apple id search underneath is cached by the
wikidata client for its own `ttl.readsMs` (7 days by default), a "no item" answer included. To
let a newly bridged artist be found sooner, lower both, or call with `refresh`.

## Methods

| Method                                         | What you get                                                     | Options                                             | MusicBrainz          |
| ---------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------- | -------------------- |
| `resolveArtistLinks(appleArtistId, options?)`  | `IdentityArtistLinksResult`: everything listed at the top        | `IdentityResolveOptions`                            | by `musicBrainzMode` |
| `resolveEntityLinks(qid, options?)`            | The same shape for an item id you already hold (no search)       | `IdentityReadOptions`                               | never                |
| `getArticleTitles(appleArtistId, options?)`    | `IdentityArticleTitles \| null`: `{ qid, titles, homeLanguage }` | `IdentityArticleTitlesOptions`                      | never                |
| `getEntityArticleTitles(qid, options?)`        | The same for an item id you already hold (no search)             | `IdentityReadOptions`                               | never                |
| `prefetchEntityArticleTitles(qids, options?)`  | `IdentityArticleTitlesPrefetch`: `{ failed, error? }`            | `IdentityReadOptions`                               | never                |
| `findEntityByAppleId(appleArtistId, options?)` | `WikidataExternalIdMatch \| null`: `{ qid, sitelinkCount }`      | `IdentityReadOptions`                               | never                |
| `disambiguateSameName(artists, options?)`      | A copy of the list, same-name entries cleaned up                 | `IdentitySameNameOptions` and `IdentityReadOptions` | never                |

`appleArtistId` is a string of digits, or a number that is a safe integer (pass an id above 2^53
as a string: as a number it has already lost digits). `qid` is a Wikidata item id (`Q` and
digits). Use `getArticleTitles` for lists and grids and `resolveArtistLinks` for the one artist a
person is looking at (with `priority: 'high'`).

`prefetchEntityArticleTitles` is for a list whose item ids you stored: it reads the sitelinks of
all of them, up to 50 ids per request, into the entries the title lookups read, so each
`getArticleTitles(id, { knownQid })` or `getEntityArticleTitles(qid)` after it sends only the
origin claims it needs, if any. Await it before the lookups: a lookup that starts first sends its
own sitelinks request.

```ts
import { createIdentityBridge } from 'music-api-toolkit/identity';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const wikimedia = createWikimediaClient({ userAgent: 'example-app/1.0 (https://example.org/contact)' });
const bridge = createIdentityBridge({ wikidata: createWikidataClient({ wikimedia }) });

const stored = [
  { appleArtistId: '1000000001', qid: 'Q1000001' },
  { appleArtistId: '1000000002', qid: 'Q1000002' },
];
const { failed } = await bridge.prefetchEntityArticleTitles(stored.map((artist) => artist.qid));
if (failed.length > 0) console.warn(`${String(failed.length)} items are read one by one`);
for (const artist of stored) {
  const titles = await bridge.getArticleTitles(artist.appleArtistId, { knownQid: artist.qid });
  console.log(titles?.titles);
}
```

### Read options

Every method takes the `IdentityReadOptions`:

| Option       | Default               | Meaning                                                                                      |
| ------------ | --------------------- | -------------------------------------------------------------------------------------------- |
| `priority`   | `'normal'`            | A `RequestPriority`: `'high'`, `'normal'` or `'low'`. `'high'` for a read a person waits on. |
| `refresh`    | `false`               | `true`: go to the network. See [`refresh`](#refresh).                                        |
| `ticket`     | a new ticket per call | A `QueueTicket` from `createQueueTicket`, to group several calls into one.                   |
| `maxQueueMs` | each client's own     | The longest each request of the call may wait for its turn before it is sent, or `false`.    |

- **`priority`, `ticket` and `maxQueueMs`** are handed to every Wikidata and MusicBrainz request
  the call makes. One ticket per call means that within its priority the call keeps its place in
  each queue for all of its requests: a call's follow-up requests never queue behind calls that
  started after it.
- **`maxQueueMs`.** A request that waits longer rejects with `TimeoutError` (`queued: true`)
  without being sent, and the call answers that failure like any other. A positive number or
  `false`.
- A `ticket` that is not a ticket rejects with `TypeError`, an invalid `maxQueueMs` with
  `RangeError`, before any request and also for a call the caches would answer.

`getArticleTitles` takes the `IdentityArticleTitlesOptions`, which add `knownQid`: an item id
you stored for this artist; the Apple id search is skipped and this item is read. A value that is
not an item id is ignored. The Apple id is validated either way. For an item id without an Apple
id, call `getEntityArticleTitles(qid)`.

`resolveArtistLinks` takes the `IdentityResolveOptions`, which add:

| Option            | Default | Meaning                                                                                   |
| ----------------- | ------- | ----------------------------------------------------------------------------------------- |
| `musicBrainzMode` | `'off'` | An `IdentityMusicBrainzMode`. See [MusicBrainz modes](#musicbrainz-modes).                |
| `knownQid`        | none    | An item id you stored earlier for this artist. A value that is not an item id is ignored. |
| `allowNameMatch`  | `false` | Opens the guess by name. Needs `artistName`.                                              |
| `artistName`      | none    | The name exactly as Apple Music spells it, or a function that resolves it.                |

- **`knownQid`** is used without any search while it still yields an article in the configured
  editions; otherwise the identifier routes run. Under `'when-unbridged-or-no-mbid'` an item
  without a P434 still gets the one cached MusicBrainz lookup for its MBID (its failure makes the
  result `partial`). While the stored item exists, the [name match](#the-name-match) stays closed.
- **`artistName`** as a function is called at most once per call and only when the name is
  needed (see [The name match](#the-name-match)).

`disambiguateSameName` takes the `IdentitySameNameOptions` (`dropUnresolved`, see
[Same-name search results](#same-name-search-results)) together with the read options, which
apply to its Apple id searches.

### How the routes work

1. **Apple id search.** Wikidata is searched for the item whose statement P2850 ("Apple Music
   artist ID") equals the id. One request, cached by the wikidata client.
2. **Item details.** First the Wikipedia sitelinks of that item, alone; then the MusicBrainz
   artist id (P434), inception (P571) or work period start (P2031), and country of origin (P495)
   or citizenship (P27); then the label of that country. These are slim reads, one per property,
   because a full entity read cannot be filtered and weighs hundreds of kilobytes for a
   well-known artist. The sitelinks go first because they are the one read a result cannot do
   without, and the Action API lane sends one request at a time.
3. **MusicBrainz, if the mode allows it.** When no item carries the Apple id, MusicBrainz is asked
   for the artist that has the Apple Music URL among its relations, in every storefront form
   (`appleStorefronts`) plus the legacy iTunes form, in one batched lookup. That artist's
   Wikidata relation, or else the item that carries the MBID (P434), is the item.
4. **Name match, if you opted in.** Only when the Apple id search answered "none". See
   [The name match](#the-name-match).

### Request cost

Requests sent when nothing is cached (counted with a fake `fetch` against the built package).
Not counted: up to two repeats of a search when the search backend answers "busy", the one
repeat of a failed sitelinks read, and nothing the clients below do on their own.

| Call                                               | Requests                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------- |
| `findEntityByAppleId`                              | 1 (the Apple id search).                                                        |
| `resolveEntityLinks`                               | 5 to 7 Wikidata reads; 1 when the item does not exist.                          |
| `resolveArtistLinks`, a bridged artist             | 6 to 8: the search, then the reads of `resolveEntityLinks`.                     |
| `resolveArtistLinks`, an unbridged artist, `'off'` | 1.                                                                              |
| `resolveArtistLinks`, an unbridged artist, a mode  | 2 when MusicBrainz knows no artist; else more, see below.                       |
| The name match, when it opens                      | 1 name search, 1 P434 read per exact-name candidate, 1 P2850 read, 4 to 6 more. |
| `getArticleTitles`                                 | 1 to 4, see below; 1 fewer with `knownQid`.                                     |
| `getEntityArticleTitles`                           | 1 to 3: as `getArticleTitles` without the search.                               |
| `prefetchEntityArticleTitles`                      | 1 per 50 ids; none when every id has a fresh entry.                             |
| `disambiguateSameName`                             | 1 Apple id search per entry that shares its name with another and has an id.    |

- **The detail reads of one item:** the sitelinks, P434, P571 (then P2031 when P571 gives no year),
  P495 (then P27 when P495 is empty), and the origin label when a country was found.
- **`'when-unbridged-or-no-mbid'`** sends one MusicBrainz request more for a bridged artist whose
  item has no P434.
- **An unbridged artist in a MusicBrainz mode:** the search, the MusicBrainz URL lookup, then,
  when it names an artist, a second MusicBrainz request (the artist's relations), a P434 search
  when the artist has no Wikidata relation, and the 5 to 7 detail reads when an item is found.
- **With `knownQid`:** the cost of `resolveEntityLinks` while the stored item still has an
  article in the configured editions; otherwise that plus the routes above.
- **The name match:** at most 5 exact-name candidates are read; the 4 to 6 detail reads leave
  out P434.

`getArticleTitles`:

- 1: the search finds no item (and no MusicBrainz-enabled resolve stored one for this artist), or
  an item whose sitelink count is 0. An unknown count (`sitelinkCount: null`) reads the
  sitelinks.
- 2 (search, sitelinks): every article the sitelinks read returns is in `languages`. The
  sitelinks read asks for `languages` plus every edition of `homeWikiByCountry`.
- 3 (P495) or 4 (P495 empty, then P27): the item has an article in an edition of
  `homeWikiByCountry` that is not one of `languages`. With the default table and
  `languages: ['en']` that is every artist with an article in another edition of the table.
  `homeWikiByCountry: false` pins the cost to 2.
- After `prefetchEntityArticleTitles` of the item: 0 for an item with articles in `languages`
  only, else its 1 or 2 origin claims.

`prefetchEntityArticleTitles` cuts the list (repeats counted once) into chunks of 50 ids, the
most `wbgetentities` takes from an anonymous client, and reads each chunk with the wikidata
client's `getSitelinks`, asking for the same editions as the single read (`languages` plus every
edition of `homeWikiByCountry`). Only the ids without a fresh entry are sent, so a chunk costs
one request or none; with `refresh` every id is sent.

All Wikidata reads run in the Wikimedia client's Action lane, one at a time by default, so a cold
full resolve is a serial chain of requests and a cold list of thirty artists a much longer one.
On a slow connection the Wikimedia client's slow-request pause (see [wikimedia](wikimedia.md))
adds to that chain. The answers are cached afterwards (7 days by default, here and in the
wikidata client).

### What rejects

- **`resolveArtistLinks`** rejects only for misuse: `TypeError` for an id that is not all digits
  (or a number that is not a safe integer), an unknown `musicBrainzMode`, a mode other than
  `'off'` on a bridge created without a MusicBrainz client, an invalid `ticket`, or, once the name
  is searched for, an `artistName` that holds a lone surrogate; `RangeError`
  for an invalid `maxQueueMs`. A provider failure is reported in the result (`failed`, `partial`
  or `stale`). A `TypeError` or `RangeError` raised below the bridge is a mistake in the code,
  not an outage, and rejects too.
- **`resolveEntityLinks`** rejects with `TypeError` for anything that is not an item id; the rest
  as `resolveArtistLinks`.
- **`getArticleTitles`, `getEntityArticleTitles` and `findEntityByAppleId`** reject on a
  failure, and with `TypeError` for an id of the wrong form. `getArticleTitles` answers `null`
  for no item, an item without any sitelink, or an item without an article in the configured
  editions.
- **`disambiguateSameName`** never rejects for a provider failure.
- **`prefetchEntityArticleTitles`** never rejects for a provider failure: a chunk whose request
  fails stores nothing, its ids are listed in `failed` (with the first failure as `error`, and a
  warning to the logger), and the other chunks are stored all the same. It rejects with
  `TypeError` for a list that is not an array of item ids or an invalid `ticket`, and with
  `RangeError` for an invalid `maxQueueMs`, before any request; a `TypeError` or `RangeError`
  raised below it rejects too.

Every message the bridge throws starts with `identity: `.

## Reading a result

```ts
import type { IdentityArtistLinksResult } from 'music-api-toolkit/identity';

function summarise(result: IdentityArtistLinksResult): string {
  if (result.status === 'failed') return 'unknown: no route answered';
  if (result.status === 'none') return 'no Wikidata item';
  const { qid, mbid, titles, matchedBy } = result.links;
  const freshness =
    result.stale === true ? 'partly from an older stored copy' : result.partial ? 'incomplete' : 'complete';
  return `${qid} via ${matchedBy}, MBID ${mbid ?? 'none'}, ${Object.keys(titles).length} titles, ${freshness}`;
}
```

Results are deep-frozen and typed `readonly`, and `links` may be the very object another caller
holds: copy it before changing it.

### `status`

| Status   | Meaning                                                                | Cached | What to do                                   |
| -------- | ---------------------------------------------------------------------- | ------ | -------------------------------------------- |
| `found`  | An item stands behind `links`.                                         | yes    | Use it.                                      |
| `none`   | Every route that was asked answered, and none leads to an item.        | yes    | Show the artist without Wikipedia data.      |
| `failed` | No route answered. `links` says nothing about the artist; see `error`. | no     | Show a retry state; do not store "has none". |

The difference between `none` and `failed` is the point of the type. An outage must not be read
as "this artist has no biography", and above all must not be persisted that way.

### `partial`

`partial: true` comes only with `status: 'found'`. The titles are in, but an optional read (the
MBID, active-since, origin) failed. Only those nulls say nothing about the artist. A partial
result is never cached: the next call repeats the failed reads only, because the others are
cached one level down. `error` carries the first failure.

### `stale`

`stale: true` comes only with `status: 'found'`. A stored complete result for the same artist
answers in place of a failure:

- after a failed lookup, `links` is that stored copy (`partial: false`);
- after a failed optional read (`partial: true` as well), `links` keeps the item and the titles
  just read, and every one of the MBID, active-since and origin that is `null` comes from the
  copy: also one whose own read answered "no statement", so a value removed from the item can
  come back.

`error` carries the failure, `staleAgeMs` the time since the copy was stored, in milliseconds,
and `onStale` is called. `stale` and `staleAgeMs` are absent otherwise (`error` is also set on a
`failed` and a `partial` result).

Every Wikidata read a result is built from is made with `staleOnError: 'never'`, whatever the
wikidata client's own setting. So this is the one place where the bridge answers a failure from
an older copy. (`findEntityByAppleId` and the searches of `disambiguateSameName` are single reads
handed through: they follow the wikidata client's own `staleOnError`, `'never'` by default. The
[ticketmaster](ticketmaster.md) client has a fallback of its own, described on its page.) The
conditions:

- the bridge's `staleOnError` covers the call: with the default `'reads'` the call did not ask for
  `refresh`; with `'reads-and-refresh'` a failed `refresh` is answered this way too; with
  `'never'` no call is;
- the copy is the bridge's own entry for exactly this call (the Wikidata-only resolve, the
  MusicBrainz-enabled resolve and `resolveEntityLinks` each have their own) and the cache still
  holds it: the bridge's default in-memory cache keeps a copy for up to `ttl.maxStaleMs` while it
  is among its 500 most recently used entries and the process lives; a cache of your own for as
  long as its `peek` answers;
- the copy is no older than `ttl.maxStaleMs` (30 days by default). Beyond it the result is
  `failed` (or `partial`), as if there were no copy; `0` switches stale answers off;
- the copy has an item behind it. A stored miss ("none") never answers a failure: past its
  lifetime it says nothing about the artist;
- for a partial result, the copy is about the same item.

Any provider failure qualifies, whatever its class. A name match never answers this way, and
neither do `getArticleTitles`, `getEntityArticleTitles` and `findEntityByAppleId`, which reject.
Treat a stale result as displayable, not as a fresh confirmation: do not overwrite stored ids
from it.

### `refresh`

`refresh: true` on any read skips every stored answer on the way (the bridge's own entries, and
the Wikidata reads and cached MusicBrainz lookups below them) and replaces them with what comes
back. A failure is reported: `resolveArtistLinks` and `resolveEntityLinks` answer `failed` or
`partial`, and not `stale` unless the bridge was created with
`staleOnError: 'reads-and-refresh'`; the other methods reject. A stored name match does not
stand in for MusicBrainz on a refresh, and the name-match verdict itself is asked again.

### `links`

| Field          | Meaning                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qid`          | The Wikidata item id (`Q` and digits), or `null`. Persist it as `knownQid` unless `matchedBy` is `'name'`.                                              |
| `mbid`         | The MusicBrainz artist id: the item's P434 first, the MusicBrainz lookup second. Always `null` when `matchedBy` is `'name'`.                            |
| `activeSince`  | Year of P571 (a group's inception), else of P2031 (a person's work period start), or `null`; a date known only to the decade or century is passed over. |
| `origin`       | `{ qid, label }` of P495 (country of origin), else P27 (citizenship), or `null`.                                                                        |
| `titles`       | Wikipedia article titles keyed by edition subdomain.                                                                                                    |
| `homeLanguage` | The key in `titles` that is the artist's home-country edition, or `null`.                                                                               |
| `matchedBy`    | How the item was reached (`IdentityMatchedBy`); `null` exactly when `qid` is `null`.                                                                    |

- **`origin.label`** is the label in the first of `languages` that has one, else the
  multilingual label; `null` when there is none or the label read failed (the result is then
  `partial`).
- **`titles`** holds the configured `languages` that have an article, plus the home edition when
  there is one. It is the shape the [wikipedia](wikipedia.md) client takes as `{ titles }`.
- **`homeLanguage`** may also be one of `languages`.

A `none` answer of a MusicBrainz mode can still carry an `mbid`: MusicBrainz knows the artist
behind the Apple Music URL, and no Wikidata item was found for it.

### `matchedBy`

| Value         | The item was reached through                         | Safe to persist |
| ------------- | ---------------------------------------------------- | --------------- |
| `apple-id`    | The item's own P2850 statement.                      | yes             |
| `musicbrainz` | The MusicBrainz artist behind the Apple Music URL.   | yes             |
| `known-qid`   | The `knownQid` you passed (or `resolveEntityLinks`). | yes             |
| `name`        | The opt-in name match: a guess.                      | **no**          |

When `matchedBy` is `'name'`: do not store the ids, and do not seed another identity lookup with
them (do not pass that item's MBID to Ticketmaster, for example). The library does its part: the
MBID is withheld and the result lives under its own short-lived cache key that no call without
`allowNameMatch` can read.

### `correctedQid`

Set when a stored id has to be replaced: the `knownQid` you passed no longer leads to an article
and an identifier route found another item, or the asked item was merged and redirects to it
(`resolveEntityLinks` reports that too). Replace your stored id with this value. A name match
never produces a correction. `IdentityArticleTitles.qid` plays the same part on the titles path:
it is the item that answered, so a stored `knownQid` that differs from it is out of date.

## Languages, titles and the home edition

`languages` are Wikipedia edition subdomains in preference order. `titles` carries an entry for
each of them that has an article, and the [wikipedia](wikipedia.md) client takes that record as
it is:

```ts
import type { IdentityArtistLinks } from 'music-api-toolkit/identity';
import type { WikipediaClient } from 'music-api-toolkit/wikipedia';

async function biographyAndViews(wikipedia: WikipediaClient, links: IdentityArtistLinks) {
  const biography = await wikipedia.getBiography({ titles: links.titles });
  const pageviews = await wikipedia.getPageviewTotal({ titles: links.titles });
  return { text: biography?.text ?? null, views: pageviews.total };
}
```

An artist is often best documented in the Wikipedia of their own country. When the artist's
country (P495, else P27) is in the `homeWikiByCountry` table and the artist has an article in that
edition, `titles` carries it too and `homeLanguage` names its key, even when it is not one of your
`languages`. A band from Japan read with `languages: ['en']` comes back with `titles.en`,
`titles.ja` and `homeLanguage: 'ja'`.

The default table, `IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY`, is keyed by the country's Wikidata
item so a relabel cannot break it. It is a starting selection, not a list of all countries or of
all countries of an edition: 36 countries mapped to 20 editions (`ja`, `ko`, `es`, `fr`, `pt`,
`it`, `sv`, `nl`, `pl`, `no`, `da`, `fi`, `ru`, `uk`, `cs`, `el`, `tr`, `zh`, `de`, `en`).
Countries with several official languages and no one obvious edition are left out, and an artist
from a country that is missing gets no home edition. Extend or disable it:

```ts
import { createIdentityBridge, IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY } from 'music-api-toolkit/identity';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const wikimedia = createWikimediaClient({ userAgent: 'my-app/1.0.0 (https://example.org/contact)' });
const wikidata = createWikidataClient({ wikimedia });

const withHungarian = createIdentityBridge({
  wikidata,
  languages: ['en', 'de'],
  homeWikiByCountry: { ...IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY, Q28: 'hu' }, // Q28 = Hungary
});

const configuredLanguagesOnly = createIdentityBridge({ wikidata, homeWikiByCountry: false });
console.log(withHungarian, configuredLanguagesOnly);
```

`getArticleTitles` and `getEntityArticleTitles` answer an `IdentityArticleTitles` and report
`homeLanguage` only when the home edition is not one of `languages`: they read the origin only
for an item that has an article outside them, so that is the one case they can always answer.

Two bridges with different `languages`, tables or storefront lists may share one cache: the
settings a stored value depends on are part of its key.

## MusicBrainz modes

`musicBrainzMode` on `resolveArtistLinks`:

| Mode                          | MusicBrainz is asked                                        | Use it for                                                       |
| ----------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------- |
| `'off'` (default)             | never                                                       | Lists, grids, anything that resolves many artists.               |
| `'when-unbridged'`            | only for an unbridged artist                                | A detail page that wants the Wikipedia data.                     |
| `'when-unbridged-or-no-mbid'` | as above, and also for the MBID of an item that has no P434 | A detail page that needs the MBID, for example to find concerts. |

Why not always: the MusicBrainz API documentation says each client application must never make
more than one call per second, and the musicbrainz client sends one request at a time with a
spacing of 1,100 ms by default, per client instance. A resolve that reaches MusicBrainz waits for
its turn behind every other one, so thirty artists in a list would queue for at least half a
minute.

Details worth knowing:

- The item's own P434 is curated and wins over the URL lookup.
- When the Apple id search fails (not "answers none"), a MusicBrainz-enabled mode still asks
  MusicBrainz, so a busy search backend does not block the other identifier route. If MusicBrainz
  then finds nothing, the result is `failed`, not `none`: one route never answered.
- In `'when-unbridged'` an item the search named is not taken to MusicBrainz, whether its
  details answered or not. A named item that no longer exists counts as no item. One exception:
  while the bridge still holds a Wikidata-only "none" from before the artist was bridged, the
  mode goes on to its MusicBrainz step. When the search names the item there and it has no P434,
  MusicBrainz is asked for the MBID, because both modes share the stored result.
- In either mode a failed MusicBrainz lookup for an item that is known costs the MBID alone: the
  result is `partial`, with the titles.
- When the Apple URL forms lead to more than one MusicBrainz artist, the first in the order of
  the URLs wins.
- A resolve with MusicBrainz and one without have separate cache entries: a Wikidata-only "none"
  does not pin "none" for a caller willing to pay for the MusicBrainz route.
- The MusicBrainz lookups of a call run at the call's `priority`, with its ticket and its
  `maxQueueMs`.
- A browser does not let a page set `User-Agent`, so there MusicBrainz sees the browser's own
  string (see [musicbrainz](musicbrainz.md)).
- The storefront list (`IDENTITY_DEFAULT_APPLE_STOREFRONTS` by default) decides which URL forms
  are asked. An artist whose URL was entered under a storefront that is not listed is not found
  on this route.
- `getArticleTitles` never asks MusicBrainz itself. When the Apple id search answers "no item"
  it uses the item a MusicBrainz-enabled resolve stored earlier for the same artist in the
  bridge's cache, within that entry's lifetime or `ttl.maxStaleMs`, so a list shows the same data
  as the detail page. `refresh` renews its Wikidata reads; that stored item id is used as it is.
  Apart from it, `getArticleTitles` reads only the wikidata client's entries (search, sitelinks,
  origin claims), each within its lifetime, and stores nothing of its own.
- The sitelinks are the one read a result cannot do without: a failed sitelinks read is repeated
  once after 400 ms before the resolve gives up. It is not repeated after a failure a second
  request cannot meet differently: a `RateLimitError`, a `StalledError`, or a `TimeoutError` with
  `queued: true`.

## The name match

Off by default. With `allowNameMatch: true` and an `artistName`, an artist that no identifier
reaches can still get an article: the one Wikidata item whose name is exactly the artist's name.
Use it only where a wrong article is tolerable and visible to a person (a detail page that shows
the article's title and link), and persist nothing from it.

```ts
import type { IdentityBridge } from 'music-api-toolkit/identity';

async function linksForDetailPage(identity: IdentityBridge, appleArtistId: string, artistName: string) {
  const result = await identity.resolveArtistLinks(appleArtistId, {
    priority: 'high',
    musicBrainzMode: 'when-unbridged',
    allowNameMatch: true,
    artistName,
  });
  const isGuess = result.links.matchedBy === 'name';
  return { result, mayPersist: result.status === 'found' && !isGuess && !result.partial };
}
```

The guards, all of which must hold:

1. **Last resort.** The route opens only after the Apple id search answered "none". A failed
   search says nothing and does not open it. It also stays closed while the item you pass as
   `knownQid` exists, even without an article: the result is then what the identifier routes
   answer, which is another item, `failed` when one of them failed, or else that item without
   titles. The price: a second item of the same act that does have an article is not reached by
   name. A `knownQid` that was deleted, or that did not answer and has no stored copy, does not
   close the route.
2. **Exact name.** A candidate counts only if its label, its matched text or one of its aliases
   equals the artist name after folding case, diacritics and outer whitespace. The search runs in
   the language of the first of `languages`, over at most 7 results.
3. **A music act.** The candidate must carry a MusicBrainz artist id (P434).
4. **Exactly one.** Exactly one exact-name candidate may carry one. Two namesake acts give no
   match, and so do more than 5 exact-name candidates (the name is then too common to tell one
   act from the unread rest).
5. **The same act as MusicBrainz says.** When the MusicBrainz route found the artist of this
   Apple id, the candidate's P434 must include that MBID: an item with only other MBIDs is
   another act. That holds too when a later step of the route failed, because the bridge stored
   the artist it had found. With `cache: false` or `ttl.linksMs: 0` nothing is stored, and after
   such a failure the match is made without this guard.
6. **Not another Apple artist.** If the item lists Apple ids (P2850) and yours is not among them,
   it is another artist's item and is rejected.

And what is done with a match:

- `matchedBy` is `'name'` and `mbid` is `null`: a guess never feeds an identity match elsewhere.
- It is cached for 24 hours (`ttl.nameMatchMs`) under a key of its own. The verdict "no
  acceptable item" is cached for the same time.
- The key carries the name as the guard compares it (folded: case, diacritics, outer whitespace).
  A verdict answers for the name it was reached with; a corrected or localised name gets its own.
- It never produces a `correctedQid`, and it is never `stale`: an expired guess answers nothing,
  not even a failure. A guard that did not answer (the search or a claims read failed) gives
  `failed`; a match whose optional reads failed is `partial` and is not stored.
- While a name match for this name is fresh, a resolve that allows the name match does not ask
  MusicBrainz again (during an outage that would cost its timeout on every call). Once the match
  expires, the identifier routes are consulted first again. They reach the network once their
  own stored answers have expired (`ttl.linksMs` here, `ttl.readsMs` in the wikidata client; 7
  days each by default) or with `refresh`; until then they repeat the stored "none" and the guess
  is made anew. A `refresh` always asks MusicBrainz.
- The name search itself is not cached and ignores `refresh`; only the verdict is stored.

When `artistName` is a function, it is called at most once per call, and only when the name is
needed:

- when the name route opens;
- in a MusicBrainz mode, before MusicBrainz is asked, to look for a stored match. Under
  `'when-unbridged'` that happens once the Apple id search of this call answered "no item".
  Under `'when-unbridged-or-no-mbid'` no search has run at that point, so the function is called
  on every such call that allows the name match, unless its `knownQid` names an item that exists,
  also for an artist the search then names;
- never for a stored match on a `refresh`.

A function that throws, or a name that is empty, closes the name route silently.

## Same-name search results

A catalog search returns several entries per name: namesakes, distributor artefacts, fragments of
one artist's own catalog. `disambiguateSameName` uses external identity to clean that up.

```ts
import type { IdentityBridge } from 'music-api-toolkit/identity';

interface SearchHit {
  readonly name: string;
  readonly appleArtistId: string;
  readonly artworkUrl?: string;
}

async function cleanUp(identity: IdentityBridge, hits: readonly SearchHit[]): Promise<readonly SearchHit[]> {
  return identity.disambiguateSameName(hits, {
    // An entry no identifier reaches may go once a namesake WAS identified, if it has no picture.
    dropUnresolved: (hit) => hit.artworkUrl === undefined,
    priority: 'high',
  });
}
```

For each group of two or more entries with the same name (Unicode NFC, trimmed, lower-cased):

- entries that resolve to the same Wikidata item are fragments of one artist: the first survives;
- survivors are reordered: identified ones by sitelink count, descending, then unidentified ones
  in input order;
- an unidentified entry is removed only if `dropUnresolved` says so **and** a sibling was
  identified, so an outage (nothing resolves) can never hide an artist;
- the group keeps its positions in the list.

An entry is an `IdentitySameNameCandidate`: `{ name, appleArtistId? }` plus whatever else your
type carries; the method returns your own objects, in a new array (never the input array). An
entry without an id, one whose lookup failed, and one whose `name` is not a string count as
unidentified (the last is in no group) and are never dropped because of that alone. A
`dropUnresolved` that throws drops nothing. Ties in the sitelink count keep the input order.

A list without a repeated name is answered with a copy, without a request. The method never
rejects for a provider failure. It asks Wikidata only: one Apple id search per entry of a
colliding group, cached by the wikidata client, three at a time over all groups, with the call's
read options and one ticket for the whole list. With `refresh` a search that fails leaves its
entry unidentified, like any failed lookup here.

`disambiguateIdentitySameNameWith(artists, lookup, options?)` is the same rule over a lookup
function of your own, `(appleArtistId: string) => Promise<WikidataExternalIdMatch | null>`; it
takes the `IdentitySameNameOptions` only and throws `TypeError` for options that are not an
object or carry a field other than `dropUnresolved`. A lookup that rejects counts as
unidentified.

## Caching

| What                                                         | Lifetime                | Notes                                                                                    |
| ------------------------------------------------------------ | ----------------------- | ---------------------------------------------------------------------------------------- |
| A complete result (`found`, or `none`)                       | `ttl.linksMs`, 7 days   | Separate entries with and without MusicBrainz, and per item id for `resolveEntityLinks`. |
| A `partial`, `stale` or `failed` result                      | never                   | The entry's lifetime would serve it as the complete answer.                              |
| The MusicBrainz artist of an Apple id, its Wikidata relation | `ttl.linksMs`           | Hits and stored misses alike.                                                            |
| A name match, or "no acceptable item"                        | `ttl.nameMatchMs`, 24 h | Its own key per artist and folded name; never answers a failure.                         |

One lifetime for hits and misses, so a real miss is not pinned longer than a hit. The key shapes
(`identity:<scope>:v1:…`) are internal and may change between releases. A key holds Apple ids,
item ids, MBIDs, a tag of the bridge's settings and, for the name match, the folded artist name:
catalog data, never a secret. The same key reaches `onStale` as `StaleAnswerEvent.key`; log it as
you would log the names your users look up, not verbatim into a shared log.

The failure rule in one place: `refresh` goes to the network and, with the default
`staleOnError: 'reads'`, a failure is reported. Without it, a stored answer within its lifetime
is returned without a request, and after a failure the only older copy that ever answers is a
complete `found` result of `resolveArtistLinks` or `resolveEntityLinks`, flagged
[`stale`](#stale). The cache's own stale fallback is switched off for every entry of the bridge,
because it cannot tell a stored item from a stored miss, and every Wikidata read a result is
built from is made with `staleOnError: 'never'`: the bridge's setting governs the bridge's
results. With `cache: false` or `ttl.linksMs: 0` nothing is stored, so nothing is ever stale.

The underlying Wikidata reads have their own cache in the wikidata client (`ttl.readsMs`, 7 days
by default). `prefetchEntityArticleTitles` writes only there, into the sitelinks entries the
title lookups and the resolves read; with a wikidata client created with `cache: false` it only
spends requests. The musicbrainz client stores nothing; the bridge caches its two lookups. Pass a
`Cache` of your own to the bridge and to the wikidata client to persist across launches (the
contract is described in [core](core.md#the-cache-contract)). The stale answer needs that
cache's `peek` to return a copy past its lifetime.

## Errors

| Call                                                                | Rejects with                                                                      |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `createIdentityBridge`                                              | `ConfigError` for a missing `wikidata` client or an invalid option.               |
| `resolveArtistLinks`, `resolveEntityLinks`                          | `TypeError` or `RangeError` for misuse only. Provider failures are in the result. |
| `getArticleTitles`, `getEntityArticleTitles`, `findEntityByAppleId` | `TypeError` or `RangeError` for misuse; any error of the clients below.           |
| `disambiguateSameName`, `prefetchEntityArticleTitles`               | Never for a provider failure.                                                     |
| `disambiguateIdentitySameNameWith`                                  | `TypeError` for invalid options; never for a failed lookup.                       |

The `error` on a result, and the rejection of the titles methods, is whatever the failing read
threw, for example `RateLimitError`, `HttpError`, `TimeoutError` (with `queued: true` when the
request was never sent), `NetworkError`, `StalledError` or `ParseError` (core), or
`WikimediaApiError` (wikimedia). The bridge's own `ParseError` (`provider: 'identity'`, `url` the
Wikidata API endpoint) stands for a sitelinks answer that does not mention the asked item: an
answer that says nothing about what the bridge asked. It is a failure, never a miss, so nothing
is cached from it.

The bridge also logs a failed read through `logger.warn` with the message
`identity: <what> for <subject> got no answer from <host>: <message>` and the metadata
`{ subject, host, error }`, where `subject` is the Apple id or item id and `host` the host that
did not answer.

Test errors with the guards, not with `instanceof` (which holds within one copy of the package
only):

```ts
import { isParseError, isRateLimitError, isTimeoutError } from 'music-api-toolkit';
import type { IdentityArtistLinksResult } from 'music-api-toolkit/identity';

function retryHint(result: IdentityArtistLinksResult): string | null {
  if (result.error === undefined) return null;
  if (isRateLimitError(result.error)) return 'throttled: try again later';
  if (isTimeoutError(result.error) && result.error.queued) return 'too busy: try again later';
  if (isParseError(result.error)) return `no usable answer from ${result.error.provider}`;
  return 'a read failed';
}
```

## Known limitations

- A `stale` answer is at most `ttl.maxStaleMs` old (30 days by default). With the default 7-day
  lifetime that leaves about 23 days in which a failure is answered from the last copy; a cache
  that drops copies sooner (the default in-memory cache holds 500 entries) shortens it.
- The name search is not cached and takes no `refresh`; only its verdict is stored.
- Cold throughput is serial (one Action API request at a time by default). There is no hidden
  batching of several artists into one request.
- The default storefront list and the default home-edition table are starting selections. An
  artist outside them is not found on the MusicBrainz route, or gets no home edition.

## Unverified against the live API

Taken from provider documentation and not checked against a live response:

- the shape in which `wbgetentities` reports a redirect, and `wbgetclaims` on the redirect
  target;
- that MusicBrainz accepts the 18 `resource` parameters one lookup sends (17 storefront forms and
  the legacy iTunes form), and that it holds legacy iTunes URLs in their `us` form only;
- `sitefilter` with about 20 site ids in one sitelinks read;
- that the editions `zh-classical`, `zh-min-nan`, `zh-yue`, `bat-smg`, `fiu-vro` and `roa-rup`
  are still served from those subdomains, and that Wikidata holds labels under `lzh`, `nan`,
  `yue`, `sgs`, `vro` and `rup`. A label missing under one of them falls back to the next
  configured language and to the multilingual label;
- the country item ids `Q183`, `Q40`, `Q30`, `Q145`, `Q27`, `Q16`, `Q408` and `Q664` in the
  default home-edition table.

## Terms

As read on 2026-12-09 from the documents linked below. This is a summary, not legal advice, and
nothing here says that a particular use is permitted.

You bring your own User-Agent and are bound by each provider's terms; read them at the links.

- **User-Agent.** The Wikimedia
  [User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy)
  requires a User-Agent with the client's name and version and a contact (URL or e-mail address);
  requests without one, or with a generic one, fail with HTTP 403, and a browser's User-Agent must
  never be copied. MusicBrainz asks for `Application name/<version> ( contact-url-or-email )`
  ([MusicBrainz API](https://musicbrainz.org/doc/MusicBrainz_API)). This library: the wikimedia and
  musicbrainz factories throw `ConfigError` without a User-Agent of that form.
- **Wikimedia limits.** The
  [API rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits) page (the limits
  are described there as new in 2026 and subject to experimentation and change) gives, for
  unauthenticated requests: 200 requests a minute with a compliant User-Agent (10 without),
  Action API concurrency 1, REST API concurrency 3, below 5 requests a second. Honour a 429's
  `Retry-After`, else wait at least 5 seconds or back off exponentially; after a request that
  took more than 1 second to serve, wait 5 seconds before the next. High-volume or commercial
  users are referred to Wikimedia Enterprise. See also the
  [robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy). This library: the wikimedia
  client paces one client instance (by default one Action request at a time, 4 a second, 180 a
  minute; the limits are configurable). Two instances, or several processes behind one IP
  address, share the provider's budget, and the library cannot see that.
- **MusicBrainz limit.** The
  [rate limiting](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting) page: "All users of
  the API must ensure that each of their client applications never make more than ONE call per
  second." Above about one request a second per IP address all requests are declined (503). The
  API documentation: "Non-commercial use of this web service is free; please see our commercial
  plans or contact us if you would like to use this service commercially."
  ([supporter account types](https://metabrainz.org/supporters/account-type)) This library: the
  musicbrainz client spaces the requests of one client instance (1,100 ms by default, never under
  1,000).
- **Licences.** Wikidata data is CC0. MusicBrainz core data (artist MBIDs, URL relations) is
  CC0; its supplementary data is CC BY-NC-SA 3.0 and is not exposed by this library. Wikipedia
  text is CC BY-SA 4.0; the bridge returns article titles only, and the
  [wikipedia](wikipedia.md#attribution) page describes what that licence asks of a re-user of the
  text.
- **Coverage.** P2850 values are contributed by Wikidata editors, and not every artist has one;
  `none` is a regular answer.

This library is unofficial: it is not affiliated with, endorsed or sponsored by the Wikimedia
Foundation, the MetaBrainz Foundation or Apple Inc. Apple and Apple Music are trademarks of Apple
Inc., registered in the U.S. and other countries. Wikipedia, Wikidata and MusicBrainz are
trademarks of their respective owners. Other names are trademarks of their respective owners.

## Exports

Everything `music-api-toolkit/identity` exports (the root entry `music-api-toolkit` exports the
same names).

### Factory

- `createIdentityBridge`: `(config: IdentityBridgeConfig) => IdentityBridge`; throws
  `ConfigError` for an invalid config.

### Client type

- `IdentityBridge`: the object the factory returns: `resolveArtistLinks`, `resolveEntityLinks`,
  `getArticleTitles`, `getEntityArticleTitles`, `prefetchEntityArticleTitles`,
  `findEntityByAppleId`, `disambiguateSameName`.

### Config and option types

- `IdentityBridgeConfig`: the factory's config: `wikidata`, `musicBrainz`, `cache`, `logger`,
  `languages`, `homeWikiByCountry`, `appleStorefronts`, `ttl`, `staleOnError`, `onStale`.
- `IdentityTtlConfig`: `{ linksMs?, nameMatchMs?, maxStaleMs? }`, all in milliseconds.
- `IdentityReadOptions`: `{ priority?, refresh?, ticket?, maxQueueMs? }`, accepted by every
  method.
- `IdentityResolveOptions`: the read options plus `musicBrainzMode`, `knownQid`,
  `allowNameMatch`, `artistName`, for `resolveArtistLinks`.
- `IdentityArticleTitlesOptions`: the read options plus `knownQid`, for `getArticleTitles`.
- `IdentityMusicBrainzMode`: `'off' | 'when-unbridged' | 'when-unbridged-or-no-mbid'`.
- `IdentitySameNameOptions`: `{ dropUnresolved? }`, generic over the entry type, for the
  same-name clean-up.
- `IdentitySameNameCandidate`: the minimum shape of a same-name entry: `{ name, appleArtistId? }`.

### Result types

- `IdentityArtistLinksResult`: the answer of the two resolve methods, read-only:
  `{ status, links, partial, correctedQid?, stale?, staleAgeMs?, error? }`.
- `IdentityArtistLinks`: `{ qid, mbid, activeSince, origin, titles, homeLanguage, matchedBy }`,
  read-only.
- `IdentityMatchedBy`: `'apple-id' | 'musicbrainz' | 'known-qid' | 'name'`.
- `IdentityArticleTitles`: `{ qid, titles, homeLanguage }`, the answer of `getArticleTitles` and
  `getEntityArticleTitles`.
- `IdentityArticleTitlesPrefetch`: `{ failed, error? }`, the answer of
  `prefetchEntityArticleTitles`, read-only.

### Helpers

- `disambiguateIdentitySameNameWith`: the same-name clean-up over a lookup function of your own;
  no client needed.

### Constants

- `IDENTITY_DEFAULT_APPLE_STOREFRONTS`: the default `appleStorefronts`: 17 storefront codes, a
  starting selection (frozen).
- `IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY`: the default `homeWikiByCountry`: 36 country items →
  20 editions, a starting selection (frozen).
