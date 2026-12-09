# wikidata

```ts
import { createWikidataClient } from 'music-api-toolkit/wikidata';
```

Small, cached Wikidata reads: find the item that carries an external identifier, read its
Wikipedia sitelinks, labels, the statements of one property, and its genres. It is the layer the
[identity bridge](identity.md) is built on; use it directly when you need a statement the bridge
does not return.

Every request goes through the shared [Wikimedia client](wikimedia.md).

## Usage

```ts
import { bestClaim, createWikidataClient, yearOf } from 'music-api-toolkit/wikidata';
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
  const founded = bestClaim(await wikidata.getClaims(match.qid, 'P571'), yearOf);
  console.log(founded);

  // Skip the stored answer and ask again; a failure rejects.
  await wikidata.getClaims(match.qid, 'P571', { refresh: true, priority: 'high' });
}
```

## Configuration

`createWikidataClient(config)` takes a `WikidataClientConfig`:

| Option        | Default             | Meaning                                                                                                        |
| ------------- | ------------------- | -------------------------------------------------------------------------------------------------------------- |
| `wikimedia`   | required            | The shared Wikimedia client. Pass the same instance to every module that reads from Wikimedia.                 |
| `cache`       | own in-memory cache | A `Cache`, or `false` to store nothing (concurrent identical reads are still joined).                          |
| `logger`      | silent              | `{ debug, warn }`.                                                                                             |
| `ttl.readsMs` | 7 days              | Lifetime of every cached read here, hits and definitive misses alike. `ttl` is a `Partial<WikidataTtlConfig>`. |

A missing `wikimedia` client or a `ttl.readsMs` that is not a positive number throws `ConfigError`.

Every method takes the `WikidataReadOptions`:

| Option     | Default    | Meaning                                                                                                                                                                          |
| ---------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `priority` | `'normal'` | `'high' \| 'normal' \| 'low'`, passed to the Wikimedia gate.                                                                                                                     |
| `refresh`  | `false`    | `true`: skip the stored answer and ask the network; the answer replaces the stored one. A failure rejects, as on every read. No effect on `searchEntities`, which is not cached. |

## Methods

| Method                                              | Returns                                | Cached                     | Notes                                                                                                                                                                                                |
| --------------------------------------------------- | -------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `findEntityByExternalId(property, value, options?)` | `{ qid, sitelinkCount } \| null`       | yes                        | A `haswbstatement` search. `null` is a finished search without a hit. One request.                                                                                                                   |
| `getSitelinks(qids, { languages })`                 | `Record<qid, { qid, titles } \| null>` | per item                   | Wikipedia titles keyed by edition subdomain. `languages` is a list of editions or `'all'`. Batches of 50. `null` = no such item.                                                                     |
| `getLabels(qids, { languages })`                    | `Record<qid, string \| null>`          | per item and language list | The first of `languages` that has a label, then the multilingual label (`mul`). Batches of 50.                                                                                                       |
| `getClaims(qid, property, options?)`                | `WikidataClaim[]`                      | yes                        | The statements of one property, preferred rank first. `[]` = none, or no such item. One request per property.                                                                                        |
| `getGenres(qid, { languages, limit? })`             | `{ qid, label }[]`                     | yes                        | Genres (P136) with labels, preferred rank first; `limit` defaults to 8. A genre without a label in `languages` or `mul` is left out. Two requests cold. `refresh` renews the claims, not the labels. |
| `searchEntities(text, { language, limit? })`        | `WikidataEntitySearchCandidate[]`      | no                         | `wbsearchentities` by label or alias; `limit` defaults to 7, at most 50. An empty `text` answers `[]` without a request. The caller caches its own verdict.                                          |

Helpers for claim values:

| Helper                    | Does                                                                                                           |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `bestClaim(claims, read)` | The value of the best-ranked statement that `read` accepts. `preferred` wins over `normal` wherever it stands. |
| `itemIdOf(value)`         | `{ id: 'Q42' }` → `'Q42'`, else `null`.                                                                        |
| `yearOf(value)`           | `{ time: '+1998-04-04T00:00:00Z' }` → `1998`, negative before the common era, else `null`.                     |
| `stringOf(value)`         | A non-empty string value (external ids), else `null`.                                                          |
| `isQid(value)`            | Whether the value is an item id: `Q` and a positive number without leading zeros.                              |

## Behaviour notes

- **The sitelink count is a rank, not a figure.** `sitelinkCount` counts every Wikimedia project
  (Commons, Wikiquote, …). It orders items against each other; it is not the number of Wikipedia
  articles and not something to display.
- **Titles are keyed by edition subdomain**, the part before `.wikipedia.org` (`en`, `pt`,
  `zh-min-nan`), not by Wikidata site id (`zh_min_nanwiki`). Only language Wikipedias are
  returned, never Wikiquote, Wikinews or Commons. This module owns that mapping.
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
- **A failed read always rejects.** A read that reaches the network and fails is never answered
  from a stored copy, whatever the copy's age and with or without `refresh`: an expired `[]` or
  title list is no evidence once the source cannot be asked. Within its lifetime a stored answer
  is returned without a request. In a batched read (`getSitelinks`, `getLabels`) one failed batch
  rejects the whole call.
- **A busy search backend is asked again.** The search backend sometimes answers
  `cirrussearch-too-busy-error` in bursts; that code alone is retried, at most twice, after a
  random pause of 300 to 900 ms.
- **Input is validated before it reaches a query.** `findEntityByExternalId` rejects with
  `TypeError` unless `property` is a property id and `value` matches `/^[A-Za-z0-9._:-]+$/`: the
  value is interpolated into a search query.
- **All Action API.** Every read here runs in the Wikimedia client's Action lane, one request at a
  time by default (see [wikimedia](wikimedia.md)).

## Errors

| Error                                                                       | When                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                                               | From the factory: no `wikimedia` client, an invalid `ttl.readsMs`.                                                                                                                                                                        |
| `TypeError`                                                                 | An argument that is not an item id, property id, language code, safe external-id value or (for `searchEntities`) a string.                                                                                                                |
| `RangeError`                                                                | A `limit` that is not a positive integer (`getGenres`), or not an integer from 1 to 50 (`searchEntities`).                                                                                                                                |
| `WikidataResponseError`                                                     | An answer that is no statement about what was asked: a search cut short, a missing result list, an entity read that does not mention the asked item, a claims answer without claims. Extends `MusicApiError`, `provider` is `'wikidata'`. |
| `WikimediaApiError`                                                         | An Action API `error` body (carries `code`).                                                                                                                                                                                              |
| `RateLimitError`, `HttpError`, `TimeoutError`, `NetworkError`, `ParseError` | From the Wikimedia client, unchanged.                                                                                                                                                                                                     |

## Unverified against the live API

These are taken from the provider's documentation and were not checked against a live response:

- the error code `no-such-entity` from `wbgetclaims` for an item that does not exist (read as
  "no statements");
- the shape in which `wbgetentities` reports a redirect (`redirects.from`);
- the site id `be_x_oldwiki` for the edition at `be-tarask.wikipedia.org`. A request for
  `be-x-old` in `languages` comes back keyed as `be-tarask`;
- the cap of 50 ids per `wbgetentities` call and of 50 results per `wbsearchentities` call for an
  anonymous client.

## Terms

- Wikidata's structured data is available under
  [CC0](https://creativecommons.org/publicdomain/zero/1.0/): no attribution duty.
- The Wikimedia [User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy)
  and [rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits) apply to every
  request; the Wikimedia client enforces them.
- Statements are contributed by volunteers. Coverage of external ids such as P2850 is high for
  well-known artists and thin in the long tail.
