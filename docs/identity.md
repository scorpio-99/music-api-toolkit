# identity

```ts
import { createIdentityBridge } from 'music-api-toolkit/identity';
```

The id-first bridge. From an Apple Music artist id it finds

- the artist's **Wikidata item**,
- the **MusicBrainz artist id** (MBID),
- the **Wikipedia article titles** in the language editions you ask for,
- the year the artist has been active since, and the country of origin,

by identifiers only. It never matches by name unless you opt in, so two artists who share a name
cannot end up with one biography, one popularity figure or one tour.

The bridge sends no request of its own. It composes the [wikidata](wikidata.md) client (which
runs through the shared [wikimedia](wikimedia.md) gate) and, optionally, the
[musicbrainz](musicbrainz.md) client.

## Usage

```ts
import { createIdentityBridge } from 'music-api-toolkit/identity';
import { createMusicBrainzClient } from 'music-api-toolkit/musicbrainz';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const userAgent = { name: 'my-app', version: '1.0.0', contact: 'https://example.org/contact' };
const wikimedia = createWikimediaClient({ userAgent }); // one per process
const wikidata = createWikidataClient({ wikimedia });
const musicbrainz = createMusicBrainzClient({ userAgent });
const identity = createIdentityBridge({ wikidata, musicbrainz, languages: ['en', 'fr'] });

const result = await identity.resolveArtistLinks('1000000001', { musicBrainz: 'when-unbridged' });

switch (result.status) {
  case 'found':
    console.log(result.links.wikidataQid, result.links.mbid, result.links.titles);
    break;
  case 'none':
    console.log('No Wikidata item is linked to this artist.');
    break;
  case 'failed':
    console.warn('No answer; try again later.', result.error);
    break;
}

if (result.stale) console.warn('Answered from an older stored copy.', result.error);

// The cheap path for a list or grid: titles only, never MusicBrainz.
const titles = await identity.getArticleTitles('1000000001');

// A pull-to-refresh: skip every stored answer; a failure surfaces.
const fresh = await identity.resolveArtistLinks('1000000001', { refresh: true, priority: 'high' });
```

## How the routes work

1. **Apple id search.** Wikidata is searched for the item whose statement P2850 ("Apple Music
   artist ID") equals the id. One request, cached.
2. **Item details.** From that item: the Wikipedia sitelinks, the MusicBrainz artist id (P434),
   inception (P571) or work period start (P2031), and country of origin (P495) or citizenship
   (P27) with its label. These are slim reads, one per property, because a full entity read cannot
   be filtered and weighs hundreds of kilobytes for a well-known artist.
3. **MusicBrainz, if the mode allows it.** When no item carries the Apple id, MusicBrainz is asked
   for the artist that has the Apple Music URL among its relations, in every storefront form
   (`appleStorefronts`) in one batched lookup. That artist's Wikidata relation, or else the item
   that carries the MBID (P434), is the item.
4. **Name match, if you opted in.** Only when the Apple id search answered "none". See
   [The name match](#the-name-match).

## Choosing a method

| Method                                      | What you get                                               | Requests when nothing is cached                                                                                           | MusicBrainz           |
| ------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `resolveArtistLinks(appleArtistId, opts?)`  | `ArtistLinksResult`: everything above                      | 6 to 8 Wikidata reads; plus 1 or 2 MusicBrainz turns when the mode opens                                                  | by `musicBrainz` mode |
| `resolveEntityLinks(qid, opts?)`            | The same shape for an item id you already hold (no search) | 5 to 7 Wikidata reads                                                                                                     | never                 |
| `getArticleTitles(appleArtistId, opts?)`    | `{ qid, titles, homeLanguage } \| null`                    | 2 for most artists (search, sitelinks); up to 4 when the item has an article outside `languages`; 1 fewer with `knownQid` | never                 |
| `findEntityByAppleId(appleArtistId, opts?)` | `{ qid, sitelinkCount } \| null`                           | 1                                                                                                                         | never                 |
| `disambiguateSameName(artists, opts?)`      | The list, same-name entries cleaned up                     | 1 per entry that shares its name with another                                                                             | never                 |

All Wikidata reads run in the Wikimedia client's Action lane, one at a time by default. A cold
full resolve therefore takes a couple of seconds and a cold list of thirty artists considerably
longer; every read is cached for 7 days afterwards. Use `getArticleTitles` for lists and grids and
`resolveArtistLinks` for the one artist a person is looking at (with `priority: 'high'`).

`resolveArtistLinks` rejects only for misuse: `TypeError` for an id that is not all digits, an
unknown `musicBrainz` mode, or a mode other than `'off'` on a bridge created without a MusicBrainz
client. A provider failure is reported in the result (`failed`, `partial` or `stale`).
`getArticleTitles` and `findEntityByAppleId` reject on a failure. `getArticleTitles` answers
`null` for no item, an item without any sitelink, or an item without an article in the configured
editions.

## Configuration

`createIdentityBridge(config)` takes an `IdentityBridgeConfig`:

| Option              | Default                        | Meaning                                                                                                                                                                                                                                                              |
| ------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wikidata`          | required                       | The client from `createWikidataClient`.                                                                                                                                                                                                                              |
| `musicbrainz`       | none                           | The client from `createMusicBrainzClient`. Without it every `musicBrainz` mode other than `'off'` rejects with `TypeError`.                                                                                                                                          |
| `cache`             | own in-memory cache            | A `Cache`, or `false` to store nothing (concurrent identical resolves are still joined).                                                                                                                                                                             |
| `logger`            | silent                         | `{ debug, warn }`.                                                                                                                                                                                                                                                   |
| `languages`         | `['en']`                       | Wikipedia editions (subdomains: `en`, `pt`, `zh-min-nan`) whose titles a result carries, in preference order. Also the label language order and, first entry, the language of the name search.                                                                       |
| `homeWikiByCountry` | `DEFAULT_HOME_WIKI_BY_COUNTRY` | Country item → the Wikipedia edition of that country. `false` for none.                                                                                                                                                                                              |
| `appleStorefronts`  | `DEFAULT_APPLE_STOREFRONTS`    | Storefronts whose artist-URL form is asked of MusicBrainz.                                                                                                                                                                                                           |
| `ttl.linksMs`       | 7 days                         | Identifier results, hits and definitive misses alike, and the MusicBrainz lookups behind them. `ttl` is a `Partial<IdentityTtlConfig>`.                                                                                                                              |
| `ttl.nameMatchMs`   | 24 hours                       | Name-match verdicts (a match, or "no acceptable item"), each stored for the name it was reached with: a guess the identifier routes must get the chance to replace.                                                                                                  |
| `ttl.maxStaleMs`    | 30 days                        | How old a stored complete result may be to answer a failed lookup as [`stale`](#stale). Artist ids and titles change rarely, and 30 days is what the in-memory cache keeps anyway; the bound matters for a persistent cache that keeps entries for good. `0`: never. |

An invalid option throws `ConfigError` when the bridge is created: a missing `wikidata` client, a
`languages` or `appleStorefronts` list that is empty or holds anything but edition codes or
two-letter storefront codes, a `homeWikiByCountry` entry that is not item id → edition code, a
`ttl.linksMs` or `ttl.nameMatchMs` that is not a positive number, a `ttl.maxStaleMs` that is
negative or not finite.

`languages` and the home-edition table name editions by subdomain, and a result is keyed by the
real subdomain, so `articleUrl(key, title)` always builds a valid URL. Two other spellings are
read as the edition they mean: `be-x-old` as `be-tarask` (the edition moved; its sitelink still
carries the old name) and `nb` as `no` (Bokmål is written at `no.wikipedia.org`). Where an
edition is not named after its language, the origin label and the name search are asked in the
language code: `zh-classical` → `lzh`, `zh-min-nan` → `nan`, `zh-yue` → `yue`, `bat-smg` → `sgs`,
`fiu-vro` → `vro`, `roa-rup` → `rup`, `no` → `nb`, `simple` → `en`.

`ttl.linksMs` governs the bridge's entries only. The Apple id search underneath is cached by the
wikidata client for its own `ttl.readsMs` (7 days by default), a "no item" answer included. To let
a newly bridged artist be found sooner, lower both, or call with `refresh`.

Every read method takes the `IdentityReadOptions`:

| Option     | Default    | Meaning                                                                                                  |
| ---------- | ---------- | -------------------------------------------------------------------------------------------------------- |
| `priority` | `'normal'` | `'high' \| 'normal' \| 'low'`, passed to the Wikimedia gate. `'high'` for a read a person is waiting on. |
| `refresh`  | `false`    | `true`: go to the network; a failure surfaces. See [`refresh`](#refresh).                                |

`getArticleTitles` also takes `knownQid` (an item id you hold: the search is skipped).
`resolveArtistLinks` takes the `IdentityResolveOptions`, which add:

| Option           | Default | Meaning                                                                                                                                                                                            |
| ---------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `musicBrainz`    | `'off'` | See [MusicBrainz modes](#musicbrainz-modes).                                                                                                                                                       |
| `knownQid`       | none    | An item id you stored earlier for this artist. It is used without any search while it still yields an article in the configured editions. A value that is not an item id is ignored.               |
| `allowNameMatch` | `false` | Opens the guess by name. Needs `artistName`.                                                                                                                                                       |
| `artistName`     | none    | The name exactly as Apple Music spells it, or a function that resolves it. The function is called at most once per call, and only when the name is needed (see [The name match](#the-name-match)). |

## Reading a result

```ts
import type { ArtistLinksResult } from 'music-api-toolkit/identity';

function summarise(result: ArtistLinksResult): string {
  if (result.status === 'failed') return 'unknown: no route answered';
  if (result.status === 'none') return 'no Wikidata item';
  const { wikidataQid, mbid, titles, matchedBy } = result.links;
  const complete = result.partial
    ? 'some optional fields did not load'
    : result.stale
      ? 'an older stored copy'
      : 'complete';
  return `${wikidataQid} via ${matchedBy}, MBID ${mbid ?? 'none'}, ${Object.keys(titles).length} titles, ${complete}`;
}
```

### `status`

| Status   | Meaning                                                                                               | Cached | What to do                                   |
| -------- | ----------------------------------------------------------------------------------------------------- | ------ | -------------------------------------------- |
| `found`  | An item stands behind `links`.                                                                        | yes    | Use it.                                      |
| `none`   | Every route that was asked answered, and none leads to an item. A statement about the artist.         | yes    | Show the artist without Wikipedia data.      |
| `failed` | No route answered. The nulls in `links` are **no statement** about the artist. `error` has the cause. | no     | Show a retry state; do not store "has none". |

The difference between `none` and `failed` is the point of the type. An outage must not be read as
"this artist has no biography", and above all must not be persisted that way.

### `partial`

`partial: true` comes only with `status: 'found'`. The titles are in, but an optional read (the
MBID, active-since, origin) failed. Only those nulls are no statement. A partial result is never
cached: the next call repeats the failed reads only, because the others are cached one level
down. `error` carries the first failure.

### `stale`

`stale: true` comes only with `status: 'found'` and `partial: false`. The lookup failed, or an
optional read did, and `links` is the last complete result the bridge stored for this artist,
possibly past its lifetime, in place of a `failed` or partial one. `error` carries the failure
and `staleAgeMs` the time since that copy was stored, in milliseconds. Both fields are absent
otherwise. This is the one place in the library where a read may be answered
from an older copy after a failure. The conditions:

- the call did not ask for `refresh`;
- the copy is the bridge's own entry for exactly this call (the Wikidata-only resolve, the
  MusicBrainz-enabled resolve and `resolveEntityLinks` each have their own) and the cache still
  holds it: the in-memory cache keeps a copy for 30 days from the moment it was stored
  (`maxStaleMs`), a cache of your own for as long as its `peek` answers;
- the copy is no older than `ttl.maxStaleMs` (30 days by default). Beyond it the result is
  `failed` (or `partial`), as if there were no copy; `0` switches stale answers off;
- the copy has an item behind it. A stored "none" never answers a failure: past its lifetime a
  remembered miss is no evidence;
- for a partial result, the copy is about the same item.

Any failure qualifies, whatever its class. A name match never answers this way, and neither do
`getArticleTitles` and `findEntityByAppleId`, which reject. Treat a stale result as displayable,
not as a fresh confirmation: do not overwrite stored ids from it.

### `refresh`

`refresh: true` on any read skips every stored answer on the way (the bridge's own entries, and
the Wikidata and MusicBrainz reads below them) and replaces them with what comes back. A failure
surfaces: `resolveArtistLinks` and `resolveEntityLinks` answer `failed` or `partial`, never
`stale`; `getArticleTitles` and `findEntityByAppleId` reject. A stored name match does not stand
in for MusicBrainz on a refresh, and the name-match verdict itself is asked again.

### `links`

| Field          | Meaning                                                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `wikidataQid`  | The item, or `null`.                                                                                                         |
| `mbid`         | The MusicBrainz artist id: the item's P434 first, the MusicBrainz lookup second. Always `null` when `matchedBy` is `'name'`. |
| `activeSince`  | Year of P571 (a group's inception), else of P2031 (a person's work period start).                                            |
| `origin`       | `{ qid, label }` of P495 (country of origin), else P27 (citizenship); the label in the first of `languages` that has one.    |
| `titles`       | Wikipedia article titles keyed by edition: the configured `languages` that exist, plus the home edition when there is one.   |
| `homeLanguage` | The key in `titles` that is the artist's home-country edition (it may also be one of `languages`), or `null`.                |
| `matchedBy`    | How the item was reached; `null` exactly when `wikidataQid` is `null`.                                                       |

### `matchedBy`

| Value         | The item was reached through                         | Safe to persist |
| ------------- | ---------------------------------------------------- | --------------- |
| `apple-id`    | The item's own P2850 statement.                      | yes             |
| `musicbrainz` | The MusicBrainz artist behind the Apple Music URL.   | yes             |
| `known-qid`   | The `knownQid` you passed (or `resolveEntityLinks`). | yes             |
| `name`        | The opt-in name match: a guess.                      | **no**          |

When `matchedBy` is `'name'`: do not store the ids, and do not seed another identity lookup with
them (do not pass that item's MBID to Ticketmaster, for example). The library enforces its part:
the MBID is withheld and the result lives under its own short-lived cache key that no call
without `allowNameMatch` can read.

### `correctedQid`

Set when a stored id has to be replaced: the `knownQid` you passed no longer leads to an article
and an identifier route found another item, or the asked item was merged and redirects to it
(`resolveEntityLinks` reports that too). Replace your stored id with this value. A name match
never produces a correction.

## Languages, titles and the home edition

`languages` are Wikipedia edition subdomains in preference order. `titles` carries an entry for
each of them that has an article:

```ts
import type { ArtistLinks } from 'music-api-toolkit/identity';

function wikipediaArticles(links: ArtistLinks): { lang: string; title: string }[] {
  // Exactly the shape the wikipedia module takes for pageviews.
  return Object.entries(links.titles).map(([lang, title]) => ({ lang, title }));
}
```

An artist is often best documented in the Wikipedia of their own country. When the artist's
country (P495, else P27) is in the `homeWikiByCountry` table and the artist has an article in that
edition, `titles` carries it too and `homeLanguage` names its key, even when it is not one of your
`languages`. A Japanese band read with `languages: ['en']` comes back with `titles.en` and
`titles.ja` and `homeLanguage: 'ja'`.

The default table, `DEFAULT_HOME_WIKI_BY_COUNTRY`, is keyed by the country's Wikidata item so a
relabel cannot break it. It covers the countries of 20 editions (`ja`, `ko`, `es`, `fr`, `pt`,
`it`, `sv`, `nl`, `pl`, `no`, `da`, `fi`, `ru`, `uk`, `cs`, `el`, `tr`, `zh`, `de`, `en`) and
leaves out countries with several official languages and no one obvious edition. Extend or
disable it:

```ts
import { createIdentityBridge, DEFAULT_HOME_WIKI_BY_COUNTRY } from 'music-api-toolkit/identity';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const wikimedia = createWikimediaClient({ userAgent: 'my-app/1.0.0 (https://example.org/contact)' });
const wikidata = createWikidataClient({ wikimedia });

const withHungarian = createIdentityBridge({
  wikidata,
  languages: ['en', 'de'],
  homeWikiByCountry: { ...DEFAULT_HOME_WIKI_BY_COUNTRY, Q28: 'hu' }, // Q28 = Hungary
});

const configuredLanguagesOnly = createIdentityBridge({ wikidata, homeWikiByCountry: false });
```

`getArticleTitles` reports `homeLanguage` only when the home edition is not one of `languages`:
it reads the origin only for an item that has an article outside them, so that is the one case it
can always answer.

Two bridges with different `languages` or tables may share one cache: the settings are part of
every key.

## MusicBrainz modes

`musicBrainz` on `resolveArtistLinks`:

| Mode                          | MusicBrainz is asked                                        | Use it for                                                       |
| ----------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------- |
| `'off'` (default)             | never                                                       | Lists, grids, anything that resolves many artists.               |
| `'when-unbridged'`            | only when no Wikidata item carries the Apple id             | A detail page that wants the Wikipedia data.                     |
| `'when-unbridged-or-no-mbid'` | as above, and also for the MBID of an item that has no P434 | A detail page that needs the MBID, for example to find concerts. |

Why not always: MusicBrainz allows one request a second per client, and the client enforces it. A
resolve that reaches MusicBrainz waits for its turn behind every other one. Thirty artists in a
list would queue for half a minute.

Details worth knowing:

- The item's own P434 is curated and wins over the URL lookup.
- When the Apple id search fails (not "answers none"), a MusicBrainz-enabled mode still asks
  MusicBrainz, so a busy search backend does not block the other identifier route. If MusicBrainz
  then finds nothing, the result is `failed`, not `none`: one route never answered.
- In `'when-unbridged'` an item the search named is never taken to MusicBrainz, whether its
  details answered or not. A named item that no longer exists counts as no item.
- In `'when-unbridged-or-no-mbid'` a failed MusicBrainz lookup for an item that is known costs the
  MBID alone: the result is `partial`, with the titles.
- When the Apple URL forms lead to more than one MusicBrainz artist, the first in the order of
  the URLs wins.
- A resolve with MusicBrainz and one without have separate cache entries: a Wikidata-only "none"
  does not pin "none" for a caller willing to pay for the MusicBrainz route.
- In a browser MusicBrainz cannot be given a User-Agent (see [musicbrainz](musicbrainz.md)).
- `getArticleTitles` never asks MusicBrainz itself, but when the Apple id search answers "no
  item" it uses the item a MusicBrainz-enabled resolve stored earlier for the same artist in the
  bridge's cache, at any age the cache still holds, so a list shows the same data as the detail
  page. `refresh` renews its Wikidata reads; that stored item id is used as it is. Apart from it,
  `getArticleTitles` reads only the wikidata client's entries (search, sitelinks, origin claims),
  each within its lifetime, and stores nothing of its own.
- The sitelinks are the one read a result cannot do without: a failed sitelinks read is repeated
  once after 400 ms before the resolve gives up.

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
    musicBrainz: 'when-unbridged',
    allowNameMatch: true,
    artistName,
  });
  const isGuess = result.links.matchedBy === 'name';
  return { result, mayPersist: result.status === 'found' && !isGuess && !result.partial };
}
```

The guards, all of which must hold:

1. **Last resort.** The route opens only after the Apple id search answered "none". A failed
   search says nothing and does not open it.
2. **Exact name.** A candidate counts only if its label, its matched text or one of its aliases
   equals the artist name after folding case, diacritics and outer whitespace. The search runs in
   the first of `languages`, over at most 7 results.
3. **A music act.** The candidate must carry a MusicBrainz artist id (P434).
4. **Exactly one.** Exactly one exact-name candidate may carry one. Two namesake acts give no
   match, and so do more than 5 exact-name candidates (the name is then too common to tell one
   act from the unread rest).
5. **Not another Apple artist.** If the item lists Apple ids (P2850) and yours is not among them,
   it is another artist's item and is rejected.

And what is done with a match:

- `matchedBy` is `'name'` and `mbid` is `null`: a guess never feeds an identity match elsewhere.
- It is cached for 24 hours (`ttl.nameMatchMs`) under a key of its own, so the identifier routes
  get the chance to replace it. The verdict "no acceptable item" is cached for the same time.
- The key carries the name as the guard compares it (folded: case, diacritics, outer whitespace).
  A verdict answers for the name it was reached with; a corrected or localised name gets its own.
- It never produces a `correctedQid`, and it is never `stale`: an expired guess answers nothing,
  not even a failure. A guard that did not answer (the search or a claims read failed) gives
  `failed`; a match whose optional reads failed is `partial` and is not stored.
- While a name match for this name is fresh, a resolve that allows the name match does not ask
  MusicBrainz again (during an outage that would cost its timeout on every call); once the match
  expires, MusicBrainz is asked first and an identifier replaces the guess. A `refresh` always
  asks MusicBrainz.

When `artistName` is a function, it is called at most once per call, and only when the name is
needed: when the name route opens, and, in a MusicBrainz mode, before MusicBrainz is asked, to
look for that stored match. The second case is skipped when the Apple id search of this call
named an item or failed, and on a `refresh`. In `'when-unbridged-or-no-mbid'` no search has run at
that point, so the function is called on every such call that allows the name match and is not answered by `knownQid`. A function
that throws, or a name that is empty, closes the name route silently.

## Same-name search results

A catalog search returns several entries per name: namesakes, distributor artefacts, fragments of
one artist's own catalog. `disambiguateSameName` uses external identity to clean that up.

```ts
import type { IdentityBridge } from 'music-api-toolkit/identity';

interface SearchHit {
  name: string;
  appleArtistId: string;
  artworkUrl?: string;
}

async function cleanUp(identity: IdentityBridge, hits: SearchHit[]): Promise<SearchHit[]> {
  return identity.disambiguateSameName(hits, {
    // An entry no identifier reaches may go once a namesake WAS identified, if it has no picture.
    dropUnresolved: (hit) => !hit.artworkUrl,
  });
}
```

For each group of two or more entries with the same name (trimmed, lower-cased):

- entries that resolve to the same Wikidata item are fragments of one artist: the first survives;
- survivors are reordered: identified ones by sitelink count, descending, then unidentified ones
  in input order;
- an unidentified entry is removed only if `dropUnresolved` says so **and** a sibling was
  identified, so an outage (nothing resolves) can never hide an artist;
- the group keeps its positions in the list.

A list without a repeated name is returned as the same array instance, without a request. The
method never rejects for a provider failure. `disambiguateSameNameWith(artists, lookup, options)`
is the same rule over a lookup function of your own.

## Caching

| What                                                         | Lifetime                | Notes                                                                                    |
| ------------------------------------------------------------ | ----------------------- | ---------------------------------------------------------------------------------------- |
| A complete result (`found`, or `none`)                       | `ttl.linksMs`, 7 d      | Separate entries with and without MusicBrainz, and per item id for `resolveEntityLinks`. |
| A `partial`, `stale` or `failed` result                      | never                   | The entry's lifetime would serve it as the complete answer.                              |
| The MusicBrainz artist of an Apple id, its Wikidata relation | `ttl.linksMs`           | Hits and "none" alike.                                                                   |
| A name match, or "no acceptable item"                        | `ttl.nameMatchMs`, 24 h | Its own key per artist and folded name; never answers a failure.                         |

One lifetime for hits and misses lets a newly bridged artist heal within it; a longer one would
pin a real miss.

The failure rule in one place: `refresh` goes to the network and a failure surfaces. Without it,
a stored answer within its lifetime is returned without a request, and after a failure the only
older copy that ever answers is a complete `found` result of `resolveArtistLinks` or
`resolveEntityLinks`, flagged [`stale`](#stale). The cache's own stale fallback is switched off
for every entry of the bridge and of the wikidata client (`neverStale`), because it cannot tell a
stored item from a stored miss. With `cache: false` nothing is stored, so nothing is ever stale.

The underlying Wikidata reads have their own cache in the wikidata client (7 days). Pass a `Cache`
of your own to both to persist across launches ([core](core.md#the-cache-contract)). The stale
answer needs that cache's `peek` to return a copy past its lifetime.

## Errors

| Call                                      | Rejects with                                                                                                           |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `createIdentityBridge`                    | `ConfigError` for a missing `wikidata` client or an invalid option.                                                    |
| `resolveArtistLinks`                      | `TypeError` for misuse only. Provider failures are `status: 'failed'`, `partial: true` or `stale: true`, with `error`. |
| `resolveEntityLinks`                      | `TypeError` for anything that is not an item id. Provider failures as above.                                           |
| `getArticleTitles`, `findEntityByAppleId` | `TypeError` for an id that is not all digits; any error of the wikidata and wikimedia modules.                         |
| `disambiguateSameName`                    | Never for a provider failure.                                                                                          |

The `error` on a result is whatever the failing read threw: `RateLimitError`, `HttpError`,
`TimeoutError`, `NetworkError`, `WikimediaApiError`, `WikidataResponseError`. The bridge also logs
it through `logger.warn` with the host that did not answer.

## Known limitations

- A `stale` answer is at most `ttl.maxStaleMs` old (30 days). With the default 7-day lifetime
  that leaves about 23 days in which a failure is answered from the last copy; a cache that drops
  copies sooner shortens it.
- Unverified against the live API: that the editions `zh-classical`, `zh-min-nan`, `zh-yue`,
  `bat-smg`, `fiu-vro` and `roa-rup` are still served from those subdomains, and that Wikidata
  holds labels under `lzh`, `nan`, `yue`, `sgs`, `vro` and `rup`. A label missing under one of
  them falls back to the next configured language and to the multilingual label.
- The name search is not cached and takes no `refresh`; only its verdict is stored.
- Cold throughput is serial (one Action API request at a time). There is no hidden batching of
  several artists into one request.

## Unverified against the live API

Taken from provider documentation and not checked against a live response:

- the shape in which `wbgetentities` reports a redirect, and `wbgetclaims` on the redirect
  target;
- that MusicBrainz accepts the 18 `resource` parameters one lookup sends (17 storefront forms and
  the legacy iTunes form);
- `sitefilter` with about 20 site ids in one sitelinks read;
- the country item ids `Q183`, `Q40`, `Q30`, `Q145`, `Q27`, `Q16`, `Q408` and `Q664` in the
  default home-edition table.

## Terms

- **User-Agent.** Wikimedia and MusicBrainz both require a client that identifies itself with a
  name, a version and a contact. Both clients refuse to start without one.
- **Wikimedia limits.** Unauthenticated: Action API one request at a time, below 5 requests a
  second, 200 requests a minute with a compliant User-Agent. Enforced per client instance by the
  wikimedia module; several processes behind one IP address share the budget, and the library
  cannot see that.
  ([User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
  [rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits))
- **MusicBrainz limit.** One call a second per client application; non-commercial use is free,
  commercial users are asked to contact MetaBrainz first.
  ([rate limiting](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting),
  [supporter plans](https://metabrainz.org/supporters/account-type))
- **Licences.** Wikidata data is CC0. The library reads only MusicBrainz core data (artist ids,
  URL relations), which is CC0. Wikipedia text fetched with the titles is CC BY-SA 4.0: see
  [wikipedia](wikipedia.md#your-attribution-duty).
- **Coverage.** P2850 values are contributed by Wikidata editors. Coverage is high for well-known
  artists and thin in the long tail; `none` is a common and correct answer.
- This library is not affiliated with or endorsed by the Wikimedia Foundation, the MetaBrainz
  Foundation or Apple Inc.
