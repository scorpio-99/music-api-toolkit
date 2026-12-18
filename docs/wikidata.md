# wikidata

```ts
import { createWikidataClient } from 'music-api-toolkit/wikidata';
```

Small, cached Wikidata reads: find the item (entity) that carries an external identifier, read
its Wikipedia sitelinks, labels, the statements of one property, and its genres. It is the layer
the [identity bridge](identity.md) is built on; use it directly when you need a statement the
bridge does not return.

Every request goes through the shared [Wikimedia client](wikimedia.md): this factory takes that
client, not a `fetch` and not a User-Agent of its own. Every read runs in the Wikimedia client's
Action lane, one request at a time by default.

The names this page uses from core (errors and their guards, `Cache`, `Logger`, `RequestPriority`,
`QueueTicket`, `StaleAnswerEvent`, …) are documented in [core.md](core.md); the root entry exports
them too. `WikimediaApiError` and the edition helpers come from [wikimedia](wikimedia.md).

Contents:

- [Usage](#usage)
- [Configuration](#configuration)
- [Methods](#methods)
- [Behaviour and the provider rule behind it](#behaviour-and-the-provider-rule-behind-it)
- [Caching](#caching)
- [Errors](#errors)
- [Known limitations](#known-limitations)
- [Unverified against the live API](#unverified-against-the-live-api)
- [Terms](#terms)
- [Exports](#exports)

## Usage

```ts
import { bestWikidataClaim, createWikidataClient, wikidataYearOf } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const wikimedia = createWikimediaClient({ userAgent: 'my-app/1.0.0 (https://example.org/contact)' });
const wikidata = createWikidataClient({ wikimedia, ttl: { readsMs: 24 * 60 * 60 * 1000 } });

// The item whose "Apple Music artist ID" (P2850) is 1000000001
const match = await wikidata.findEntityByExternalId('P2850', '1000000001');
if (match !== null) {
  const sitelinks = await wikidata.getSitelinks([match.qid], { languages: ['en', 'fr'] });
  console.log(sitelinks[match.qid]?.titles); // { en: '…', fr: '…' }

  const genres = await wikidata.getGenres(match.qid, { languages: ['en'] });
  console.log(genres.map((genre) => genre.label));

  // Inception (P571) as a year, preferred rank first
  const founded = bestWikidataClaim(await wikidata.getClaims(match.qid, 'P571'), wikidataYearOf);
  console.log(founded);

  // Skip the stored answer and ask again; a failure rejects.
  await wikidata.getClaims(match.qid, 'P571', { refresh: true, priority: 'high' });
}
```

## Configuration

`createWikidataClient(config)` takes a `WikidataClientConfig`:

| Option           | Default             | Meaning                                                                                                           |
| ---------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `wikimedia`      | required            | The shared `WikimediaClient`. Pass the same instance to every module that reads from Wikimedia.                   |
| `cache`          | own in-memory cache | A `Cache`, or `false` to store nothing (concurrent identical reads are still joined).                             |
| `logger`         | silent              | A `Logger`. A logger that throws or rejects never fails a read.                                                   |
| `ttl.readsMs`    | 7 days              | Lifetime of every cached read, hits and stored misses alike. `0`: every read is fetched, nothing stored.          |
| `ttl.maxStaleMs` | 30 days             | How old a stored copy may be to answer a failed read; read only when `staleOnError` is not `'never'`. `0`: never. |
| `staleOnError`   | `'never'`           | `StaleOnError`: whether a cached read whose request failed may be answered from an older stored copy.             |
| `onStale`        | none                | `(event: StaleAnswerEvent) => unknown`, called every time a read is answered from an older copy.                  |

`ttl` is a `WikidataTtlConfig`; both fields are optional non-negative numbers.

The factory throws `ConfigError` (`provider: 'wikidata'`, message prefixed `wikidata:`) for a
missing `wikimedia` client, an option name it does not know (at the top level or inside `ttl`;
the message lists the known ones), a `cache` that is not a `Cache` or `false`, `null` for any
option or `ttl` field (leave it out for the default), a `logger` that is not an object, a negative
or non-number `ttl` value, an
unknown `staleOnError`, and an `onStale` that is not a function.

Every method takes the `WikidataReadOptions`; where a method needs more (`languages`, `language`,
`limit`), those fields sit in the same options object (`WikidataSitelinksOptions`,
`WikidataLabelsOptions`, `WikidataGenresOptions`, `WikidataEntitySearchOptions`):

| Option         | Default                | Meaning                                                                                 |
| -------------- | ---------------------- | --------------------------------------------------------------------------------------- |
| `priority`     | `'normal'`             | A `RequestPriority`, passed to the Wikimedia client.                                    |
| `refresh`      | `false`                | `true`: skip the stored answer and ask the network; the answer replaces the stored one. |
| `staleOnError` | the client's           | This read's mode in place of the client's; anything else rejects with `TypeError`.      |
| `ticket`       | none                   | A `QueueTicket`, passed to the Wikimedia client with every request of the read.         |
| `maxQueueMs`   | the Wikimedia client's | The queue bound of every request of the read.                                           |

- A failed `refresh` rejects, unless the read's `staleOnError` is `'reads-and-refresh'`.
- `refresh` and `staleOnError` have no effect on `searchEntities`, which is not cached.
- A read answered from the cache sends nothing; a read that joins one in flight shares its request
  and that request's place in the queue.
- A caller that builds a result of its own from several reads passes `staleOnError: 'never'`, so
  that no part of it is an old copy presented as fresh. The identity bridge does that.
- There is no per-call timeout here: the Wikimedia client's `timeoutMs` applies.

## Methods

| Method                                              | Resolves                                                    | Cached                     |
| --------------------------------------------------- | ----------------------------------------------------------- | -------------------------- |
| `findEntityByExternalId(property, value, options?)` | `WikidataExternalIdMatch \| null`                           | yes                        |
| `getSitelinks(qids, { languages })`                 | `Readonly<Record<string, WikidataEntitySitelinks \| null>>` | per item                   |
| `getLabels(qids, { languages })`                    | `Readonly<Record<string, string \| null>>`                  | per item and language list |
| `getClaims(qid, property, options?)`                | `readonly WikidataClaim[]`                                  | yes                        |
| `getGenres(qid, { languages, limit? })`             | `readonly WikidataEntityLabel[]`                            | yes                        |
| `searchEntities(text, { language, limit? })`        | `readonly WikidataEntitySearchCandidate[]`                  | no                         |

**`findEntityByExternalId`** runs a `haswbstatement` search for the item whose statement
`property` equals `value`, and answers `{ qid, sitelinkCount }`. `null` is a finished search
without a hit. One request, up to three when the search backend answers busy. `sitelinkCount` is
`null` when the answer carried no count: unknown, not zero.

**`getSitelinks`** answers Wikipedia titles as `{ qid, titles }`, `titles` keyed by edition
subdomain. `languages` is a non-empty list of edition codes or `'all'`. Batches of 50; only the
ids without a fresh entry are requested (all of them on a `refresh`). The result is keyed by the
ids as asked. `null` = no such item.

**`getLabels`** answers the first of `languages` that has a label, then the multilingual label
(`mul`). Batches of 50. `null` = no label in those languages, or no such item (the two are not
told apart).

**`getClaims`** answers the statements of one property as `{ rank, value }`, preferred rank first,
the order inside a rank kept. `[]` = none, or no such item. One request per property.

**`getGenres`** answers genres (P136) as `{ qid, label }`, preferred rank first; `limit` defaults
to 8. A genre without a label in `languages` or `mul` is left out. Two requests cold (the claims,
one label batch). `refresh` renews the claims, not the labels.

**`searchEntities`** runs `wbsearchentities` by label or alias in one language; `limit` defaults to
7, at most 50. An empty or blank `text` answers `[]` without a request. One request, up to three
when the search backend answers busy. The caller caches its own verdict.

The result shapes:

| Type                            | Fields                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `WikidataExternalIdMatch`       | `qid: string`, `sitelinkCount: number \| null`                                                      |
| `WikidataEntitySitelinks`       | `qid: string` (the item that answered), `titles: Readonly<Record<string, string>>`                  |
| `WikidataClaim`                 | `rank: WikidataClaimRank` (`'preferred' \| 'normal'`), `value: unknown` (the raw datavalue)         |
| `WikidataEntityLabel`           | `qid: string`, `label: string`                                                                      |
| `WikidataEntitySearchCandidate` | `qid: string`, `label: string \| null`, `aliases: readonly string[]`, `matchedText: string \| null` |

A claim `value` is a string (external ids), `{ id: 'Q…' }` (items) or `{ time: '+1998-…' }`
(points in time). `matchedText` is the label or alias the search matched on.

Every result is typed `readonly`. The result of every cached read (all methods but
`searchEntities`) is deep-frozen and may be the very object another caller holds; the answer of
`searchEntities` is frozen too and shared by callers that joined one search. Copy a result before
changing it.

Helpers for claim values and ids:

| Helper                            | Does                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------ |
| `bestWikidataClaim(claims, read)` | The value of the best-ranked statement that `read` accepts, or `null` when none is usable. |
| `wikidataItemIdOf(value)`         | `{ id: 'Q1000001' }` → `'Q1000001'`, else `null`.                                          |
| `wikidataYearOf(value)`           | `{ time: '+1998-04-04T00:00:00Z' }` → `1998`, negative before the common era, else `null`. |
| `wikidataStringOf(value)`         | A non-empty string value (external ids), else `null`.                                      |
| `isWikidataQid(value)`            | Whether the value is an item id: `Q` and a positive number without leading zeros.          |

`bestWikidataClaim`: `preferred` is Wikidata's own "current value" mark, so it wins over `normal`
wherever it stands in the list; within a rank the first value `read` accepts wins.

`wikidataYearOf`: only a date known at least to the year gives a year. One known only to the decade,
the century or coarser (`precision` below 9) gives `null`: its digits name some year inside that
span, not a known one.

The Wikipedia edition helpers (`wikipediaEditionSubdomain`, `wikipediaEditionLanguage`) are on
[wikimedia](wikimedia.md#edition-names).

## Behaviour and the provider rule behind it

- **The sitelink count is a rank, not a figure.** `sitelinkCount` counts every Wikimedia project
  (Commons, Wikiquote, …). It orders items against each other; it is not the number of Wikipedia
  articles and not something to display. `null` says nothing about the item's articles: read the
  sitelinks for that.
- **Titles are keyed by edition subdomain**, the part before `.wikipedia.org` (`en`, `pt`,
  `zh-min-nan`), not by Wikidata site id (`zh_min_nanwiki`). Only language Wikipedias are
  returned, never Wikiquote, Wikinews or Commons. In `languages`, `be-x-old` is read as
  `be-tarask` and `nb` as `no`, and the titles come back under those subdomains.
- **Redirects are followed.** When an item was merged into another, `getSitelinks` answers under
  the id you asked for, and the entry's `qid` names the item that answered.
- **One property per claims request.** The API cannot filter a full-claims read, which weighs
  hundreds of kilobytes for a well-known item, so `getClaims` asks for one property at a time.
- **Deprecated statements are never returned**, and neither are statements without a value
  ("unknown value", "no value").
- **A busy search backend is asked again.** The search backend sometimes answers
  `cirrussearch-too-busy-error` in bursts; that code alone is retried, at most twice, after a
  random pause of 300 to 900 ms. A rate-limit answer is not retried: it pauses the Wikimedia
  client and rejects.
- **Input is validated before it reaches a query.** `findEntityByExternalId` rejects with
  `TypeError` unless `property` is a property id and `value` matches `/^[A-Za-z0-9._:-]+$/`: the
  value is interpolated into a search query. Item ids, language codes (lower-case, at most 20
  characters) and `qids` arrays are checked too.
- **The provider's limits** are kept by the Wikimedia client; see
  [wikimedia](wikimedia.md#behaviour-and-the-provider-rule-behind-it).

## Caching

- **A miss is cached, a failure is not.** `null`, `[]` and an item without titles are answers and
  are stored for `ttl.readsMs`, as long as a hit: an item that gains a statement is seen once the
  entry has expired, or at once with `refresh`. A search that was cut short, an entity read that
  does not mention the asked id, a claims answer without claims, and every transport failure
  reject and store nothing.
- **A failed read rejects with the default `staleOnError`.** With `'never'` a read that reaches the
  network and fails is never answered from a stored copy, whatever the copy's age and with or
  without `refresh`: the callers of these reads (a guard, an assembled result) must see the
  failure. Within its lifetime a stored answer is returned without a request. In a batched read
  (`getSitelinks`, `getLabels`) one failed batch rejects the whole call.
- **`staleOnError` lets an older copy answer.** `'reads'` answers a failed read without `refresh`
  from the stored copy, `'reads-and-refresh'` a failed `refresh` too, each at most
  `ttl.maxStaleMs` old and reported to `onStale`. A stored miss never answers, whatever the mode:
  no item, an empty claims or genre list, no label, an item without titles. An expired `[]` says
  nothing about the item once the source cannot be asked. The setting is the package-wide one:
  [the `staleOnError` rule](core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy).
  The [identity](identity.md) bridge reads with `staleOnError: 'never'` whatever the client's
  setting.
- **`onStale`** is called before the read resolves, with `event.provider` `'wikidata'` and
  `event.kind` naming the read: `external-id`, `sitelinks`, `labels` (one event per item),
  `claims`, `genres`. The list of kinds is open: match the ones you handle. In a batched read the
  events of the single ids are reported once the whole call resolves; a call that rejects reports
  none. What `onStale` throws or rejects with is dropped.
- **Genres are assembled from parts.** `getGenres` reads its claims and labels with failures
  rejecting; only the genres entry itself may be answered from an older copy of its own, with its
  own age.
- **Joined reads.** Concurrent identical reads share one request, also with `cache: false`.
  `getSitelinks` and `getLabels` join per item.
- **Cache keys** start with `wikidata:`; their shape is internal. With an injected persistent
  cache, keys carry the external ids and item ids asked for.

## Errors

- `ConfigError`: From the factory, see [Configuration](#configuration).
- `TypeError`: An argument that is not an item id, property id, language code, safe external-id
  value or (for `searchEntities`) a well-formed string (no lone surrogate); `qids` not an array;
  `languages` not a non-empty array (or, for `getSitelinks`, `'all'`); an unknown per-read `staleOnError`.
- `RangeError`: A `limit` that is not a positive integer (`getGenres`), or not an integer from 1 to
  50 (`searchEntities`).
- `ParseError`: An ok answer that is not the document the read promises. See below.
- `WikimediaApiError`: An Action API `error` body (carries `code`), other than the ones read as
  answers below.
- other: `RateLimitError`, `StalledError`, `TimeoutError`, `HttpError`, `NetworkError` from the
  Wikimedia client, unchanged.

`ParseError` (`provider: 'wikidata'`, `url` the Action API endpoint
`https://www.wikidata.org/w/api.php`) is thrown for a search that was cut short, an entity search
without a result list, an entity read that does not mention an asked item, and a claims answer
without claims. It is never cached.

`wbgetclaims` answering `no-such-entity` is read as "no statements" (`[]`), not as an error.

Every message this module raises itself starts with `wikidata:`.

## Known limitations

- Cold reads are serial: every request runs in the Action lane, one at a time by default.
- `getLabels` does not tell "no such item" from "no label in those languages".
- Ids are not coalesced across calls: pass all ids of one screen in one `getSitelinks` or
  `getLabels` call to use the batches of 50.
- Statements are contributed by volunteers; an item may lack an external id such as P2850.

## Unverified against the live API

These are taken from the provider's documentation and were not checked against a live response:

- the error code `no-such-entity` from `wbgetclaims` for an item that does not exist (read as
  "no statements");
- the shape in which `wbgetentities` reports a redirect (`redirects.from`);
- the cap of 50 ids per `wbgetentities` call and of 50 results per `wbsearchentities` call for an
  anonymous client;
- the `wb-sitelinks` page prop on a generator search as the item's sitelink count.

The edition table is listed under [wikimedia](wikimedia.md#unverified-against-the-live-api).

## Terms

As read on 2026-12-09 from the documents linked below. This is a summary, not legal advice, and
nothing here says that a particular use is permitted.

- Wikidata's structured data is licensed
  [CC0](https://creativecommons.org/publicdomain/zero/1.0/).
- Every request this module sends goes to a Wikimedia host, where the Wikimedia
  [User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
  [API rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits) and
  [robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy) apply; their rules are listed on
  [wikimedia](wikimedia.md#terms). The Wikimedia client checks the format of the User-Agent and
  paces the requests of one client instance, with defaults that can be overridden. Keeping to the
  policies is up to you.

This library is unofficial: it is not affiliated with, endorsed or sponsored by the Wikimedia
Foundation. Wikipedia and Wikidata are trademarks of their respective owners. Other names are
trademarks of their respective owners.

## Exports

Everything `music-api-toolkit/wikidata` exports (the root entry re-exports the same names).

### Factory

- `createWikidataClient`: `(config: WikidataClientConfig) => WikidataClient`.

### Client type

- `WikidataClient`: the object the factory returns: `findEntityByExternalId`, `getSitelinks`,
  `getLabels`, `getClaims`, `getGenres`, `searchEntities`.

### Config and option types

- `WikidataClientConfig`: the factory's options (`wikimedia`, `cache`, `logger`, `ttl`,
  `staleOnError`, `onStale`).
- `WikidataTtlConfig`: the `ttl` object: `readsMs`, `maxStaleMs`.
- `WikidataReadOptions`: per-read options: `priority`, `refresh`, `staleOnError`, `ticket`,
  `maxQueueMs`.
- `WikidataSitelinksOptions`: `getSitelinks` options: `WikidataReadOptions` plus `languages`
  (edition codes or `'all'`).
- `WikidataLabelsOptions`: `getLabels` options: `WikidataReadOptions` plus `languages`.
- `WikidataGenresOptions`: `getGenres` options: `WikidataLabelsOptions` plus `limit` (default 8).
- `WikidataEntitySearchOptions`: `searchEntities` options: `WikidataReadOptions` plus `language` and
  `limit` (default 7, at most 50).

### Result types

- `WikidataExternalIdMatch`: `{ qid, sitelinkCount }`, the answer of `findEntityByExternalId`;
  `sitelinkCount` is `null` when unknown.
- `WikidataEntitySitelinks`: `{ qid, titles }`, one item's Wikipedia titles by edition subdomain.
- `WikidataClaim`: `{ rank, value }`, one statement's main value.
- `WikidataClaimRank`: `'preferred' | 'normal'`.
- `WikidataEntityLabel`: `{ qid, label }`, a labelled item (a genre).
- `WikidataEntitySearchCandidate`: `{ qid, label, aliases, matchedText }`, one `searchEntities` hit.

### Helpers

- `bestWikidataClaim`: the value of the best-ranked statement a reader accepts.
- `wikidataItemIdOf`: reads an item id out of a claim value.
- `wikidataYearOf`: reads the year out of a point-in-time claim value, `null` for a decade or century.
- `wikidataStringOf`: reads a non-empty string claim value.
- `isWikidataQid`: type guard for an item id (`Q1000001`).
