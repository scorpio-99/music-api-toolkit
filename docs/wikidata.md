# wikidata

```ts
import { createWikidataClient } from 'music-api-toolkit/wikidata';
```

Small, cached Wikidata reads: find the item that carries an external identifier, read its
Wikipedia sitelinks, labels, the statements of one property, and its genres. It is the layer the
[identity bridge](identity.md) is built on; use it directly when you need a statement the bridge
does not return.

Every request goes through the shared [Wikimedia client](wikimedia.md): this factory takes that
client, not a `fetch` and not a User-Agent of its own.

`Cache`, `Logger`, `ConfigError`, `MusicApiError` and the transport error classes named on this
page are exported by `music-api-toolkit/core` (and by the root entry), see [core](core.md);
`WikimediaApiError` and `WikimediaRequestPriority` by `music-api-toolkit/wikimedia`.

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

| Option           | Default             | Meaning                                                                                                                                                                                                                                                   |
| ---------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wikimedia`      | required            | The shared `WikimediaClient`. Pass the same instance to every module that reads from Wikimedia.                                                                                                                                                           |
| `cache`          | own in-memory cache | A `Cache`, or `false` to store nothing (concurrent identical reads are still joined).                                                                                                                                                                     |
| `logger`         | silent              | A `Logger` (`{ debug, warn }`). A logger that throws or rejects never fails a read.                                                                                                                                                                       |
| `ttl.readsMs`    | 7 days              | Lifetime of every cached read here, hits and definitive misses alike. A positive number. `ttl` is a `Partial<WikidataTtlConfig>`.                                                                                                                         |
| `ttl.maxStaleMs` | 30 days             | How old a stored copy may be to answer a failed read; read only when `staleOnError` is not `'never'`. A non-negative number; `0`: never.                                                                                                                  |
| `staleOnError`   | `'never'`           | `'never' \| 'reads' \| 'reads-and-refresh'` (`StaleOnError`): whether a cached read whose request failed may be answered from an older stored copy. See [the `staleOnError` rule](core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy). |
| `onStale`        | none                | `(event: StaleAnswerEvent) => unknown`, called every time a read is answered from an older copy because its request failed. What it throws or rejects with is dropped.                                                                                    |

A missing `wikimedia` client, a `ttl.readsMs` that is not a positive number, a negative
`ttl.maxStaleMs`, an unknown `staleOnError`, an `onStale` that is no function, or an unknown
option (at the top level or inside `ttl`) throws `ConfigError` (`provider: 'wikidata'`).

Every method takes the `WikidataReadOptions`; where a method needs more (`languages`, `language`,
`limit`), those fields sit in the same options object:

| Option     | Default    | Meaning                                                                                                                                                                                                                     |
| ---------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `priority` | `'normal'` | `'high' \| 'normal' \| 'low'` (`WikimediaRequestPriority`), passed to the Wikimedia gate.                                                                                                                                   |
| `refresh`  | `false`    | `true`: skip the stored answer and ask the network; the answer replaces the stored one. A failure rejects, unless the client's `staleOnError` is `'reads-and-refresh'`. No effect on `searchEntities`, which is not cached. |

There is no per-call timeout here: the Wikimedia client's `timeoutMs` applies.

## Methods

| Method                                              | Returns                                           | Cached                     | Notes                                                                                                                                                                                                                                                                |
| --------------------------------------------------- | ------------------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `findEntityByExternalId(property, value, options?)` | `WikidataExternalIdMatch \| null`                 | yes                        | A `haswbstatement` search. `{ qid, sitelinkCount }`; `null` is a finished search without a hit. One request, up to three when the search backend answers busy.                                                                                                       |
| `getSitelinks(qids, { languages })`                 | `Record<string, WikidataEntitySitelinks \| null>` | per item                   | Wikipedia titles as `{ qid, titles }`, `titles` keyed by edition subdomain. `languages` is a non-empty list of editions or `'all'`. Batches of 50; only the ids without a fresh entry are requested. The result is keyed by the ids as asked. `null` = no such item. |
| `getLabels(qids, { languages })`                    | `Record<string, string \| null>`                  | per item and language list | The first of `languages` that has a label, then the multilingual label (`mul`). Batches of 50. `null` = no label in those languages, or no such item (the two are not told apart).                                                                                   |
| `getClaims(qid, property, options?)`                | `WikidataClaim[]`                                 | yes                        | The statements of one property as `{ rank, value }`, preferred rank first. `[]` = none, or no such item. One request per property.                                                                                                                                   |
| `getGenres(qid, { languages, limit? })`             | `WikidataEntityLabel[]`                           | yes                        | Genres (P136) as `{ qid, label }`, preferred rank first; `limit` defaults to 8. A genre without a label in `languages` or `mul` is left out. Two requests cold. `refresh` renews the claims, not the labels.                                                         |
| `searchEntities(text, { language, limit? })`        | `WikidataEntitySearchCandidate[]`                 | no                         | `wbsearchentities` by label or alias; `limit` defaults to 7, at most 50. An empty `text` answers `[]` without a request. One request, up to three when the search backend answers busy. The caller caches its own verdict.                                           |

The result shapes:

| Type                            | Fields                                                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WikidataExternalIdMatch`       | `qid: string`, `sitelinkCount: number`                                                                                                                                                |
| `WikidataEntitySitelinks`       | `qid: string` (the item that answered), `titles: Record<string, string>`                                                                                                              |
| `WikidataClaim`                 | `rank: WikidataClaimRank` (`'preferred' \| 'normal'`), `value: unknown`: the raw datavalue, a string (external ids), `{ id: 'Q…' }` (items) or `{ time: '+1998-…' }` (points in time) |
| `WikidataEntityLabel`           | `qid: string`, `label: string`                                                                                                                                                        |
| `WikidataEntitySearchCandidate` | `qid: string`, `label: string \| null`, `aliases: string[]`, `matchedText: string \| null` (the label or alias the search matched on)                                                 |

Helpers for claim values and ids:

| Helper                            | Does                                                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bestWikidataClaim(claims, read)` | The value of the best-ranked statement that `read` accepts. `preferred` wins over `normal` wherever it stands; within a rank the first usable value wins. `null` when none is usable. |
| `wikidataItemIdOf(value)`         | `{ id: 'Q42' }` → `'Q42'`, else `null`.                                                                                                                                               |
| `wikidataYearOf(value)`           | `{ time: '+1998-04-04T00:00:00Z' }` → `1998`, negative before the common era, else `null`.                                                                                            |
| `wikidataStringOf(value)`         | A non-empty string value (external ids), else `null`.                                                                                                                                 |
| `isWikidataQid(value)`            | Whether the value is an item id: `Q` and a positive number without leading zeros.                                                                                                     |

Helpers for Wikipedia edition codes. An edition has a subdomain (`zh-min-nan.wikipedia.org`), a
Wikidata site id (`zh_min_nanwiki`) and a content language code (`nan`), and for some editions
they differ. This module holds the one table; `wikipedia` and `identity` read it from here:

| Helper                               | Does                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wikipediaEditionSubdomain(edition)` | The subdomain of the edition a code names: `be-x-old` → `be-tarask`, `nb` → `no`, every other code as written. No validation: a code that names no edition is returned unchanged.                                                                                                                                       |
| `wikipediaEditionLanguage(edition)`  | The language code the edition's content is written in: `zh-classical` → `lzh`, `zh-min-nan` → `nan`, `zh-yue` → `yue`, `bat-smg` → `sgs`, `fiu-vro` → `vro`, `roa-rup` → `rup`, `no` → `nb`, `simple` → `en`, and the subdomain itself for every other edition. What a Wikidata label or search language is asked with. |

## Behaviour notes

- **The sitelink count is a rank, not a figure.** `sitelinkCount` counts every Wikimedia project
  (Commons, Wikiquote, …). It orders items against each other; it is not the number of Wikipedia
  articles and not something to display.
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
- **A miss is cached, a failure is not.** `null` and `[]` are definitive answers and are stored
  for `ttl.readsMs`, as long as a hit: an item that gains a statement is seen once the entry has
  expired, or at once with `refresh`. A search that was cut short, an entity read that does not
  mention the asked id and every transport failure reject and store nothing.
- **A failed read rejects by default.** With the default `staleOnError: 'never'` a read that
  reaches the network and fails is never answered from a stored copy, whatever the copy's age and
  with or without `refresh`: the callers of these reads (a guard, an assembled result) must see
  the failure. Within its lifetime a stored answer is returned without a request. In a batched
  read (`getSitelinks`, `getLabels`) one failed batch rejects the whole call.
- **`staleOnError` lets an older copy answer.** `'reads'` answers a failed read without `refresh`
  from the stored copy, `'reads-and-refresh'` a failed `refresh` too, each at most
  `ttl.maxStaleMs` old and reported to `onStale`. A stored miss never answers, whatever the mode:
  no item, an empty claims or genre list, no label, an item without titles. An expired `[]` is no
  evidence once the source cannot be asked. The setting is the package-wide one:
  [the `staleOnError` rule](core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy). The
  [identity](identity.md) bridge builds its guards on these reads; leave the default in place for
  a client it uses unless a stale item id is acceptable there.
- **A busy search backend is asked again.** The search backend sometimes answers
  `cirrussearch-too-busy-error` in bursts; that code alone is retried, at most twice, after a
  random pause of 300 to 900 ms.
- **Input is validated before it reaches a query.** `findEntityByExternalId` rejects with
  `TypeError` unless `property` is a property id and `value` matches `/^[A-Za-z0-9._:-]+$/`: the
  value is interpolated into a search query.
- **Unknown config options are not refused.** Unlike the Wikimedia client, this factory ignores an
  option name it does not know.
- **All Action API.** Every read here runs in the Wikimedia client's Action lane, one request at a
  time by default (see [wikimedia](wikimedia.md)).

## Errors

| Error                                                                       | When                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ConfigError`                                                               | From the factory: no `wikimedia` client, an invalid `ttl.readsMs`, an unknown option.                                                                                                                                                                              |
| `TypeError`                                                                 | An argument that is not an item id, property id, language code, safe external-id value or (for `searchEntities`) a string; `qids` that is not an array; `languages` that is not a non-empty array (or, for `getSitelinks`, `'all'`).                               |
| `RangeError`                                                                | A `limit` that is not a positive integer (`getGenres`), or not an integer from 1 to 50 (`searchEntities`).                                                                                                                                                         |
| `WikidataResponseError`                                                     | An answer that is no statement about what was asked: a search cut short, a missing result list, an entity read that does not mention the asked item, a claims answer without claims. Extends `MusicApiError`, `provider` is `'wikidata'`. Exported by this module. |
| `WikimediaApiError`                                                         | An Action API `error` body (carries `code`). From `music-api-toolkit/wikimedia`.                                                                                                                                                                                   |
| `RateLimitError`, `HttpError`, `TimeoutError`, `NetworkError`, `ParseError` | From the Wikimedia client, unchanged.                                                                                                                                                                                                                              |

Every message this module raises itself starts with `wikidata:`.

## Unverified against the live API

These are taken from the provider's documentation and were not checked against a live response:

- the error code `no-such-entity` from `wbgetclaims` for an item that does not exist (read as
  "no statements");
- the shape in which `wbgetentities` reports a redirect (`redirects.from`);
- the site id `be_x_oldwiki` for the edition at `be-tarask.wikipedia.org`. A request for
  `be-x-old` in `languages` comes back keyed as `be-tarask`;
- the cap of 50 ids per `wbgetentities` call and of 50 results per `wbsearchentities` call for an
  anonymous client;
- the edition table behind `wikipediaEditionLanguage`: that each listed edition is served from
  its subdomain, and that Wikidata holds labels under each language code. `no` → `nb` and
  `simple` → `en` are the two entries the table is certain of.

## Terms

- Wikidata's structured data is licensed
  [CC0](https://creativecommons.org/publicdomain/zero/1.0/).
- Every request this module sends goes to a Wikimedia host, where the Wikimedia
  [User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
  [API rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits) and
  [robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy) apply. The Wikimedia client
  checks the format of the User-Agent and paces the requests of one client instance, with
  defaults that follow the published limits and can be overridden; see
  [wikimedia](wikimedia.md#behaviour-and-the-provider-rule-behind-it). Keeping to the policies is
  up to you.
- Statements are contributed by volunteers; an item may lack an external id such as P2850.
- This library is not affiliated with, endorsed or sponsored by the Wikimedia Foundation.

## Exports

Everything `music-api-toolkit/wikidata` exports (the root entry re-exports the same names).

### Factory

- `createWikidataClient`: `(config: WikidataClientConfig) => WikidataClient`.

### Client type

- `WikidataClient`: the object the factory returns: `findEntityByExternalId`, `getSitelinks`, `getLabels`, `getClaims`, `getGenres`, `searchEntities`.

### Config and option types

- `WikidataClientConfig`: the factory's options (`wikimedia`, `cache`, `logger`, `ttl`, `staleOnError`, `onStale`).
- `WikidataTtlConfig`: the `ttl` object: `readsMs`, `maxStaleMs`.
- `WikidataReadOptions`: per-call options: `priority`, `refresh`.

### Result types

- `WikidataExternalIdMatch`: `{ qid, sitelinkCount }`, the answer of `findEntityByExternalId`.
- `WikidataEntitySitelinks`: `{ qid, titles }`, one item's Wikipedia titles by edition subdomain.
- `WikidataClaim`: `{ rank, value }`, one statement's main value.
- `WikidataClaimRank`: `'preferred' | 'normal'`.
- `WikidataEntityLabel`: `{ qid, label }`, a labelled item (a genre).
- `WikidataEntitySearchCandidate`: `{ qid, label, aliases, matchedText }`, one `searchEntities` hit.

### Helpers

- `bestWikidataClaim`: the value of the best-ranked statement a reader accepts.
- `wikidataItemIdOf`: reads an item id out of a claim value.
- `wikidataYearOf`: reads the year out of a point-in-time claim value.
- `wikidataStringOf`: reads a non-empty string claim value.
- `isWikidataQid`: type guard for an item id (`Q42`).
- `wikipediaEditionSubdomain`: an edition code → its `*.wikipedia.org` subdomain.
- `wikipediaEditionLanguage`: an edition code → the language code of its content.

### Errors

- `WikidataResponseError`: an answer that is no statement about what was asked; never cached.
