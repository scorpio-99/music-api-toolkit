# wikipedia

```ts
import { createWikipediaClient } from 'music-api-toolkit/wikipedia';
```

Three things, for article titles you already hold:

- a **biography extract** as plain text, with the data its attribution needs;
- **pageviews** of one article, or summed across language editions: a popularity figure that
  needs no API key;
- a **spike measure**: are the last days unusually busy compared with the weeks before?

The module never searches by name: a pageview read is made for exactly the title passed, so a
guessed title yields a confidently wrong number. Take the titles from Wikidata sitelinks: the
[identity bridge](identity.md) returns them as `links.titles`, the [wikidata](wikidata.md) client
as `getSitelinks`.

The module needs a [Wikimedia client](wikimedia.md) for its requests and uses the edition table of
the [wikidata](wikidata.md) module; it has no `fetch` or `userAgent` option of its own.

## Usage

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import { createWikipediaClient, wikipediaEnBiographyCleanup } from 'music-api-toolkit/wikipedia';

const wikimedia = createWikimediaClient({
  userAgent: 'my-app/1.0.0 (https://example.org/contact)',
});
const wikipedia = createWikipediaClient({
  wikimedia,
  languages: ['en', 'fr'],
  biography: { cleanup: { en: wikipediaEnBiographyCleanup }, minLengthAfterSentenceTrim: 122 },
  pageviews: { access: 'all-access', agent: 'user' },
  ttl: { biographyMs: 7 * 86_400_000, biographyMissMs: 86_400_000, pageviewsDailyMs: 86_400_000 },
});

// Titles by edition subdomain, as Wikidata sitelinks give them.
const titles = { en: 'Example Band', fr: 'Example Band (groupe)' };

const biography = await wikipedia.getBiography({ titles }, { priority: 'high' });
if (biography !== null) {
  console.log(biography.text);
  console.log(biography.attribution.articleUrl);
}

const articles = Object.entries(titles).map(([lang, title]) => ({ lang, title }));
const pageviews = await wikipedia.getPageviewTotal(articles);
console.log(pageviews.total, pageviews.window);

const spike = await wikipedia.getPageviewSpike(articles, { priority: 'low' });
console.log(spike?.spiking ?? 'not enough data');
```

Pass the **same** Wikimedia client to this module and to the wikidata client; the limits are
counted per client instance (see [wikimedia](wikimedia.md)).

### Language codes

A language code is the edition's **subdomain** (`en`, `de`, `zh-min-nan`), not a Wikidata site id
(`zh_min_nanwiki`) and not uppercase: it becomes part of a host name, and anything but the code
form is rejected. Two codes name an edition that is served under another subdomain and are read
as that subdomain everywhere a code is accepted (`languages`, `titles` keys, `cleanup` keys, an
article's `lang`): `nb` as `no` and `be-x-old` as `be-tarask`. Every result carries the subdomain
as `lang`, so a read asked with `nb` answers with `lang: 'no'`. Where both forms are present in
one table (`titles`, `cleanup`), the subdomain's own entry wins.

## Configuration

`createWikipediaClient(config)` takes a `WikipediaClientConfig`:

| Option                   | Default                     | Meaning                                                                                                                                                                                              |
| ------------------------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wikimedia`              | required                    | The shared Wikimedia client, from `createWikimediaClient` (`music-api-toolkit/wikimedia`). Every request of this module goes through it.                                                             |
| `cache`                  | own in-memory cache         | A `Cache` (the contract is exported by `music-api-toolkit/core`), or `false` to store nothing (concurrent identical reads still share one request).                                                  |
| `logger`                 | silent                      | A `Logger` (`{ debug, warn }`, exported by `music-api-toolkit/core`). A logger that throws or rejects never fails a read.                                                                            |
| `languages`              | `['en']`                    | Language preference for `getBiography({ titles })`, in order. A non-empty array of edition codes; a repeated edition counts once.                                                                    |
| `biography`              | see [Biography](#biography) | `WikipediaBiographyOptions`. Fixed per client.                                                                                                                                                       |
| `pageviews`              | see [Pageviews](#pageviews) | `WikipediaPageviewDefaults`: the window and the traffic a pageview read counts unless the call says otherwise.                                                                                       |
| `ttl.biographyMs`        | 7 days                      | Raw extract per article, hits.                                                                                                                                                                       |
| `ttl.biographyMissMs`    | same as `ttl.biographyMs`   | Missing page, invalid title, disambiguation page, empty extract. Lower it to see a newly written article sooner.                                                                                     |
| `ttl.pageviewsMonthlyMs` | 7 days                      | Monthly pageview series.                                                                                                                                                                             |
| `ttl.pageviewsDailyMs`   | 1 day                       | Daily pageview series.                                                                                                                                                                               |
| `ttl.maxStaleMs`         | 30 days                     | How old a stored copy may be to answer a failed read; read only when `staleOnError` is not `'never'`. A non-negative number; `0`: never.                                                             |
| `staleOnError`           | `'never'`                   | `'never' \| 'reads' \| 'reads-and-refresh'` (`StaleOnError`, from `music-api-toolkit/core`): whether a read whose request failed may be answered from an older stored copy. See [Caching](#caching). |
| `onStale`                | none                        | `(event: StaleAnswerEvent) => unknown`, called every time a read is answered from an older copy because its request failed. What it throws or rejects with is dropped.                               |
| `now`                    | `Date.now`                  | Clock for the pageview windows, for tests and deterministic windows. Returns epoch milliseconds; read once per call.                                                                                 |

`ttl` is a `Partial<WikipediaTtlConfig>`; every field is a positive number of milliseconds, except
`maxStaleMs`, which may be `0`. With the default `staleOnError` no older copy answers a failed read
(see [Caching](#caching)).

Every method takes `WikipediaReadOptions` (the pageview methods take them together with their own
options):

| Option     | Default    | Meaning                                                                                                                                                                |
| ---------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `priority` | `'normal'` | `WikipediaRequestPriority`: `'high'` for a read a person is waiting on, `'normal'`, or `'low'` for background work. Passed to the Wikimedia client.                    |
| `refresh`  | `false`    | Go to the network instead of answering from the cache; the result is written. If the request fails, the call rejects (unless `staleOnError` is `'reads-and-refresh'`). |

The request timeout is the Wikimedia client's `timeoutMs`; this module has no per-call timeout.

## Biography

`getBiography(request, options?)` takes a `WikipediaBiographyRequest`: either
`{ titles, languages? }` or exactly one `WikipediaArticle` `{ lang, title }` (no fallback). It
resolves a `WikipediaBiography` or `null`.

With `titles`, the languages are tried in preference order (`request.languages`, else the
client's `languages`). Languages without an entry in `titles` are skipped; entries not in the list
are never read. The first language whose cleaned text is at least `preferredLength` long wins.
Shorter texts are kept as candidates while the walk continues, and the longest candidate wins if
no language reaches the preferred length (on equal length, the earlier language). At most one
Action API request per language tried; an extract already cached costs none.

It resolves `null` when no preferred language yields a biography: no title, page missing, a title
the edition calls invalid, a disambiguation page, or a cleaned text that is empty or under
`minLength`. It **rejects** when a request it needed failed. It never answers with a later
language because an earlier one failed (the result would then flip between calls), and never with
a stored copy in place of the failure. An invalid language code or title rejects with `TypeError`
before the first request.

`biography` options (`WikipediaBiographyOptions`):

| Option                       | Default              | Meaning                                                                                                                                                                                                                                                                                                       |
| ---------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxChars`                   | `1200`               | Characters requested from the extract API (`exchars`). A whole number of at least 1; a larger value than 1200 is sent as given.                                                                                                                                                                               |
| `introOnly`                  | `false`              | Only the lead section. Off by default: on some editions the lead is a one-sentence stub.                                                                                                                                                                                                                      |
| `minLength`                  | `40`                 | A cleaned text shorter than this is no biography (stub, shell page). A non-negative number; an empty text is none whatever the value, `0` included.                                                                                                                                                           |
| `preferredLength`            | `120`                | A cleaned text at least this long ends the language walk. A non-negative number.                                                                                                                                                                                                                              |
| `minLengthAfterSentenceTrim` | `122`                | A text that does not end on a sentence is cut back to the last one, unless fewer characters than this would remain. A non-negative number.                                                                                                                                                                    |
| `sentenceTerminators`        | `. ! ? 。 ！ ？ । ۔` | Characters that end a sentence: a starting selection for Latin, CJK, Devanagari and Arabic-script editions, not a full list. Non-empty strings.                                                                                                                                                               |
| `closingMarks`               | `" ' ” ’ » ) ]`      | Marks that may stand behind a sentence terminator without making the text incomplete (`."`, `?”`, `.)`): a starting selection for Latin-script editions, not a full list (add `」` and `』` for Japanese, `“` for German closing quotes). Non-empty strings; `[]` judges the text on its very last character. |
| `cleanup`                    | none                 | Language-specific rules (`WikipediaBiographyCleanupRules`) keyed by language code; `'*'` applies to every language and is merged with the language's own entry.                                                                                                                                               |

`maxChars` and `introOnly` are part of the cache key; the other fields apply on every read.

### The result

`WikipediaBiography`:

| Field                    | Meaning                                                                                                                                                                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`                   | Plain text: no markup, entities decoded. **Not HTML-safe**: escape it before putting it into HTML.                                                                                                                         |
| `lang`                   | The edition the text comes from, as its subdomain.                                                                                                                                                                         |
| `title`                  | The article's canonical title after redirects; may differ from the requested one.                                                                                                                                          |
| `requestedTitle`         | The title you passed.                                                                                                                                                                                                      |
| `attribution.source`     | `'Wikipedia'`.                                                                                                                                                                                                             |
| `attribution.articleUrl` | The link target for the attribution, built from the canonical title.                                                                                                                                                       |
| `attribution.license`    | `WIKIPEDIA_TEXT_LICENSE`, a `WikipediaLicenseInfo`: `{ id: 'CC-BY-SA-4.0', name, url }`.                                                                                                                                   |
| `attribution.modified`   | Always `true`: an extract has its markup, headings and pronunciation aids removed.                                                                                                                                         |
| `attribution.truncated`  | The text is shorter than the article: the API cut it at `maxChars`, the clean-up trimmed it back to a sentence end or dropped a cut-off parenthetical, or only the lead section was read (always `true` with `introOnly`). |

### Clean-up

The neutral pipeline always runs, in this order:

1. HTML comments, headings and elements with a pronunciation class are removed, content included.
   A pronunciation class is `IPA` or a class with `IPA` as one of its hyphen- or
   underscore-separated parts (`IPA-label`), in any letter case.
2. Tags are stripped, then entities decoded, so an escaped `&lt;b&gt;` stays literal text. Block
   tags (`<p>`, `<li>`, `<br>`, also written `<br/>`, …) become a space, so the words on both
   sides stay apart.
3. The API's truncation marker ("…" or "...") at the end is removed.
4. `/…/` and `[…]` groups that hold phonetic characters are removed. A pair of slashes around
   ordinary words ("AC/DC … and/or") stays.
5. Parentheticals those removals emptied are removed, including a label left with nothing behind
   its colon ("(German:)"). No language rule is needed for that.
6. A trailing parenthetical that never closes is dropped as cut off.
7. A text that does not end on a sentence terminator (closing quotes and brackets behind one are
   allowed) is cut back to the last complete sentence, unless fewer than
   `minLengthAfterSentenceTrim` characters would remain.

Steps 3, 6 and 7 set `truncated`.

What no markup identifies is language-specific, so it is opt-in. Two rule sets ship, as a starting
selection:

| Preset                        | Removes                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------- |
| `wikipediaEnBiographyCleanup` | Respelling aids ("pronunciation") and the "(born …)" clause.                                  |
| `wikipediaDeBiographyCleanup` | "Aussprache" aids, the "(\* 4. April 1998 in …)" birth convention and the legal-name clauses. |

Rules for another language are data, not regular expressions:

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import {
  createWikipediaClient,
  mergeWikipediaCleanupRules,
  wikipediaDeBiographyCleanup,
  wikipediaEnBiographyCleanup,
  type WikipediaBiographyCleanupRules,
} from 'music-api-toolkit/wikipedia';

const nlBiographyCleanup: WikipediaBiographyCleanupRules = {
  pronunciationWords: ['uitspraak'],
  parentheticalWords: ['geboren'],
};

const wikimedia = createWikimediaClient({ userAgent: 'my-app/1.0.0 (https://example.org/contact)' });
const wikipedia = createWikipediaClient({
  wikimedia,
  languages: ['nl', 'de', 'en'],
  biography: {
    cleanup: {
      '*': { transform: (text) => text.replace(/\s+/g, ' ') },
      en: wikipediaEnBiographyCleanup,
      de: mergeWikipediaCleanupRules(wikipediaDeBiographyCleanup, { parentheticalWords: ['genannt'] }),
      nl: nlBiographyCleanup,
    },
  },
});
```

| Rule                    | Effect                                                                                                                                                                                  |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pronunciationWords`    | Words that mark a pronunciation aid: an `<i>` or `<span>` whose `title` attribute contains one is removed, and so is a parenthesised label that ends in one ("(German pronunciation)"). |
| `parentheticalWords`    | A parenthetical containing one of these words is removed whole ("(born 4 April 1998)").                                                                                                 |
| `parentheticalPrefixes` | A parenthetical starting with one of these strings is removed whole.                                                                                                                    |
| `transform`             | Runs last on the finished plain text, before the length guards (`minLength`, `preferredLength`). Receives `(text, article)`, the article under its canonical title. Must be pure.       |

Words are matched case-insensitively as whole words. In a client, a `transform` that throws or
returns something other than a string is skipped: the text stays as the built-in steps made it,
the logger gets a warning, and the read does not fail.

`cleanWikipediaBiographyExtract(html, options?)` is the pipeline on its own, for callers that
fetch extracts themselves or test their rules. Its options (`WikipediaCleanExtractOptions`) are
`rules`, `article` (handed to `transform`; default an article with empty fields),
`minLengthAfterSentenceTrim` and `sentenceTerminators`. It applies no `minLength`: an extract with
nothing left comes back as an empty `text`, which `getBiography` treats as no biography. It calls
`rules.transform` directly, so here a throwing `transform` throws.

```ts
import {
  cleanWikipediaBiographyExtract,
  wikipediaEnBiographyCleanup,
  type WikipediaCleanExtractOptions,
} from 'music-api-toolkit/wikipedia';

const options: WikipediaCleanExtractOptions = {
  rules: wikipediaEnBiographyCleanup,
  article: { lang: 'en', title: 'Example Band' },
};
const { text, truncated } = cleanWikipediaBiographyExtract(
  '<p><b>Example Band</b> (born 4 April 1998) is a band.</p>',
  options,
);
console.log(text, truncated); // "Example Band is a band." false
```

## Attribution

Wikipedia text is licensed under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). For that licence, a re-user of the
text shows:

1. a **link to the article**;
2. a **licence notice**;
3. an indication that the text was **modified**; a shortened extract is a modification.

What the library returns for each of the three:

| Need                | Field                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Link to the article | `attribution.articleUrl`, for the article the text came from (`biography.lang` and `biography.title`), which may not be the one asked for first. |
| Licence notice      | `attribution.license`: SPDX `id`, `name` and `url`.                                                                                              |
| Modification        | `attribution.modified` (always `true`: an extract is cleaned) and `attribution.truncated` (the text is shorter than the article).                |

One way to word a credit line from those fields:

```ts
import type { WikipediaBiography } from 'music-api-toolkit/wikipedia';

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** "Adapted and shortened from the Wikipedia article "Example Band", licensed CC BY-SA 4.0." */
function creditLineHtml(biography: WikipediaBiography): string {
  const { articleUrl, license, truncated } = biography.attribution;
  const verb = truncated ? 'Adapted and shortened' : 'Adapted';
  return (
    `${verb} from the Wikipedia article ` +
    `<a href="${escapeHtml(articleUrl)}">${escapeHtml(biography.title)}</a>, licensed ` +
    `<a href="${escapeHtml(license.url)}">CC BY-SA 4.0</a>.`
  );
}

function creditLineText(biography: WikipediaBiography): string {
  const { articleUrl, license, truncated } = biography.attribution;
  return (
    `${truncated ? 'Adapted and shortened' : 'Adapted'} from the Wikipedia article ` +
    `"${biography.title}" (${articleUrl}), licensed ${license.id} (${license.url}).`
  );
}
```

If you store the text, store the attribution fields with it. The library returns the data; it
shows no notice itself, and what your use of the text requires is for you to check against the
licence. Nothing on this page is legal advice.

Pageview data is published under [CC0](https://creativecommons.org/publicdomain/zero/1.0/)
(`WIKIMEDIA_PAGEVIEWS_LICENSE`).

## Pageviews

What the number is: requests for an article, by default from human readers on all platforms
(`agent: 'user'`, `access: 'all-access'`), since 1 July 2015 (`WIKIPEDIA_PAGEVIEWS_FIRST_DAY`). It
is not a count of people and not a follower figure. A read is made for exactly the title passed.

| Method                                 | Returns                                                                                                                                 | Notes                                                                                                                                              |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getPageviews(article, options?)`      | `WikipediaPageviewSeries`: `article`, `window`, `access`, `agent`, `points` (`WikipediaPageviewPoint[]`: `{ date, views }`) and `total` | HTTP 404 ("no data for this title") is a series with `total: 0`; every other failure rejects.                                                      |
| `getPageviewTotal(articles, options?)` | `WikipediaPageviewTotal`: `{ total, window, editions }`, `editions` being `{ article, total }` per distinct article in input order      | The sum over exactly the articles passed, de-duplicated. If any edition fails the call rejects. An empty list is a total of `0` without a request. |
| `getPageviewSpike(articles, options?)` | `WikipediaPageviewSpike \| null`                                                                                                        | See [Spike measure](#spike-measure).                                                                                                               |

The first two take `WikipediaPageviewOptions`: the defaults below plus the read options. An
article is a `WikipediaArticle`; its `title` is trimmed and read in its space form (underscores and
spaces are equivalent), and the series carries it that way. The same edition with two different
titles is two articles. `window` on a result is the `WikipediaResolvedPageviewWindow` that was
read: `{ start, end, granularity }`, both days `YYYYMMDD`, inclusive, UTC. A point's `date` is
`YYYYMMDD`; for monthly data it is the first day of the month.

Which editions to sum is your choice: pass the articles you want counted. There is no partial
sum: a total that silently lacks an edition would understate the figure. Every edition of one call
shares one window, resolved once when the call starts.

`pageviews` defaults (`WikipediaPageviewDefaults`), each overridable per call:

| Option                | Default                | Meaning                                                                                                                                                                                                                 |
| --------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `window`              | `{ kind: 'all-time' }` | See below.                                                                                                                                                                                                              |
| `access`              | `'all-access'`         | `WikipediaPageviewAccess`: `'all-access'`, `'desktop'`, `'mobile-web'` or `'mobile-app'`.                                                                                                                               |
| `agent`               | `'user'`               | `WikipediaPageviewAgent`: `'user'`, `'all-agents'`, `'spider'` or `'automated'`.                                                                                                                                        |
| `monthPublishLagDays` | `3`                    | Days into a month before the previous month counts as published. A non-negative number.                                                                                                                                 |
| `dayPublishLagDays`   | `2`                    | Days before today that the newest daily figure is assumed published. A non-negative number.                                                                                                                             |
| `totalStore`          | `'series'`             | What `getPageviewTotal` stores per article: `'series'`, the whole series (the entry `getPageviews` reads too, about 140 points for an all-time window), or `'total'`, the one number under a key of its own. See below. |

A call can also name `now` (epoch milliseconds): the instant its window is resolved from, in place
of the client's clock, for a caller that fixes "today" for a batch of reads or replays a past day.
A value that is not a finite number rejects with `RangeError`.

`totalStore: 'total'` is for a small persistent cache that holds totals for many articles: the
series is fetched and only its sum is stored, under `wikipedia:pageview-total:v1:…`. The two
stores never read each other's entries, so a later `getPageviews` for the article fetches its
series, and a client that needs both keeps `'series'`.

Windows (`WikipediaPageviewWindow`):

| Window                                       | Covers                                                                                                                                                               | Granularity |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `{ kind: 'all-time' }`                       | From `WIKIPEDIA_PAGEVIEWS_FIRST_DAY` to the end of the last full, published month.                                                                                   | monthly     |
| `{ kind: 'months', count }`                  | The last `count` full, published months.                                                                                                                             | monthly     |
| `{ kind: 'days', count }`                    | The last `count` published days.                                                                                                                                     | daily       |
| `{ kind: 'range', start, end, granularity }` | Explicit, inclusive, `YYYYMMDD` in UTC; a start before `WIKIPEDIA_PAGEVIEWS_FIRST_DAY` is moved to it. For monthly granularity pass first-of-month and end-of-month. | as given    |

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import {
  createWikipediaClient,
  measureWikipediaPageviewSpike,
  resolveWikipediaPageviewWindow,
  type WikipediaPageviewAccess,
  type WikipediaPageviewAgent,
} from 'music-api-toolkit/wikipedia';

const wikimedia = createWikimediaClient({ userAgent: 'my-app/1.0.0 (https://example.org/contact)' });
const wikipedia = createWikipediaClient({ wikimedia });

const lastYear = await wikipedia.getPageviews(
  { lang: 'en', title: 'Example Band' },
  { window: { kind: 'months', count: 12 } },
);
console.log(lastYear.total, lastYear.points.length);

// Desktop readers only, from the network; a failed refresh rejects.
const access: WikipediaPageviewAccess = 'desktop';
const agent: WikipediaPageviewAgent = 'user';
const daily = await wikipedia.getPageviews(
  { lang: 'en', title: 'Example Band' },
  { window: { kind: 'days', count: 67 }, access, agent, refresh: true },
);

// The spike measure over series you hold; `null` without a full baseline.
const spike = measureWikipediaPageviewSpike([daily], { recentDays: 7, baselineDays: 53 });
console.log(spike === null ? 'not enough data' : spike.spiking);

// The window a call would use, without a request:
console.log(resolveWikipediaPageviewWindow({ kind: 'all-time' }, Date.now(), { monthPublishLagDays: 3 }));
```

Behaviour and the reason behind it:

- **Full, published months only.** The running month is partial, and the aggregate of the month
  just closed appears a day or two late. Read too early it yields a short series that would then
  be cached, so monthly windows end on the last full month once `monthPublishLagDays` have passed.
  Daily windows end `dayPublishLagDays` before today for the same reason.
- **One request at a time.** This module reads the editions of one call one after another, each
  awaited before the next is sent, and the Wikimedia client runs the pageview endpoints in its
  metrics lane: by default one request at a time, starts at least 250 ms apart. A total over _n_
  editions costs _n_ requests in a row. The metrics lane runs beside the client's REST and Action
  lanes, under its shared per-second and per-minute budgets (see [wikimedia](wikimedia.md)).
- **The first failure ends the loop.** The remaining requests are not sent; the editions already
  answered stay cached.
- **No stored copy answers a failure by default.** A failed read rejects, with or without
  `refresh`: an old series in place of the failure would enter a sum as if it were the figure
  asked for. `staleOnError` changes that for a caller that would rather show an older figure and
  be told (see [Caching](#caching)).
- **`points` may have gaps.** Only buckets the API returned are listed; a day or month without
  views may be absent.

## Spike measure

`getPageviewSpike(articles, options?)` reads a daily window for the articles and compares its last
`recentDays` with the `baselineDays` before them. The window is `recentDays + baselineDays` and
`leadInDays` in front of them (7 by default, so 67 days with the defaults). The lead-in days are
not measured; they only show that the article existed when the baseline began. `leadInDays` is a
whole number of at least 0 (`RangeError` otherwise); with 0 a single absent day at the baseline's
start gives no judgement. `access` and `agent` in its options
(`WikipediaPageviewSpikeReadOptions`: the measure's options, the read options, `access`, `agent`,
`leadInDays` and `now`) pick the traffic counted for this call, like on the other pageview reads, and are part of
each series' cache key; without them the client's defaults apply. The publishing lag is the
client's `dayPublishLagDays`.

`measureWikipediaPageviewSpike(series, options?)` is the same measure as a pure function over
daily series of one window that you already hold. It takes the `WikipediaPageviewSpikeOptions`:

| Option                  | Default | Meaning                                                                                  |
| ----------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `recentDays`            | `7`     | Length of the recent period. A whole number of at least 1.                               |
| `baselineDays`          | `53`    | Length of the baseline period before it. The whole period must be there to compare with. |
| `minRatio`              | `2.5`   | Recent daily average divided by baseline daily average needed to spike.                  |
| `minRecentDailyAverage` | `50`    | A recent daily average below this never counts as a spike.                               |
| `minDaysWithData`       | `30`    | Fewer dates with data than this in the two periods: no judgement.                        |

The result (`WikipediaPageviewSpike`) is
`{ recentDailyAverage, baselineDailyAverage, ratio, spiking }`. `ratio` is `null` when the baseline
average is 0, and such a result never spikes. The editions are summed per calendar date (two
series of one window can differ in length, because a day without views may be absent), a date no
series reports counts as 0 views, and the averages divide by the length of the period, not by the
number of days with data.

The measure returns `null`, no judgement, when there is no full baseline to compare with:

- no article or no series was passed;
- the window holds fewer days than `recentDays + baselineDays`;
- no series reports a date on or before the baseline's first day. Only the run of absent days at
  the **start** of the window is read as "before the article existed"; counted as zeros, those
  days would thin a young article's baseline until an ordinary week looks like a spike. An absent
  day after the first date with data is a day without views, a zero. `getPageviewSpike` reads
  `leadInDays` (7 by default) in front of the baseline, so it gives no judgement for this reason
  only when the baseline's first day and all the days in front of it are absent. A window of exactly both periods passed to
  `measureWikipediaPageviewSpike` leaves the baseline's first day as the only proof; pass a longer
  window to carry it in front of the baseline;
- fewer than `minDaysWithData` dates of the two periods carry data.

The defaults are a starting point, not a calibrated threshold.

## Caching

- The **raw** extract is cached per article, `maxChars` and `introOnly`; the clean-up runs on
  every call, so changed rules take effect at once.
- A missing page, an invalid title, a disambiguation page and an empty extract are cached as a
  miss (`ttl.biographyMissMs`).
- Pageview series are cached per article, resolved window, access and agent; a series with
  `total: 0` from a 404 is cached like any other. The resolved window is part of the key, so a new
  month or day starts a new entry by itself.
- With `totalStore: 'total'`, `getPageviewTotal` stores one number per article, window, access and
  agent instead of the series.
- Keys have the shape `wikipedia:extract:v1:…`, `wikipedia:pageviews:v1:…` and
  `wikipedia:pageview-total:v1:…`; what follows the version is internal.
- `refresh: true` goes to the network and writes the result. A failed refresh rejects (unless
  `staleOnError` is `'reads-and-refresh'`).
- `cache: false` stores nothing; concurrent identical reads still share one request.
- A failure is never cached. With the default `staleOnError: 'never'` no read of this module is
  answered from a stored copy in place of a failure, with or without `refresh`: an old text or
  figure handed out instead of the error could not be told from a current one.
- `staleOnError: 'reads'` answers a failed read without `refresh` from the stored copy, and
  `'reads-and-refresh'` a failed `refresh` too: at most `ttl.maxStaleMs` old, never from a stored
  miss (no article, an empty extract, a series or total of zero), and reported to `onStale` once
  per article answered that way. `getPageviewTotal` then sums older and current figures without
  telling them apart in its result; `onStale` is the signal. The setting is the package-wide one:
  [the `staleOnError` rule](core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy).

## Errors

`WikipediaResponseError` is this module's own. `ConfigError`, `RateLimitError`, `HttpError`,
`TimeoutError`, `NetworkError` and `ParseError` are the core classes: import them from
`music-api-toolkit/core` (or the root entry). `WikimediaApiError` comes from
`music-api-toolkit/wikimedia`.

| Error                                                                       | When                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                                               | Creating a client without `wikimedia`, with `languages` that is not a non-empty array of valid edition codes, or with an invalid `biography.maxChars`, `sentenceTerminators` or length option, pageview default (`window`, `access`, `agent`, a publish lag), `ttl` field or `now`, or with an unknown option (at the top level or inside `biography`, `pageviews` or `ttl`). `provider` is `'wikipedia'`. |
| `TypeError`                                                                 | A call with an invalid language code, title, access or agent, a request that is no object, or `articles` that is not an array; a spike series that is not daily or whose window differs from the first one's. Before any request.                                                                                                                                                                          |
| `RangeError`                                                                | A window with a count below 1, a malformed date or granularity, or a start after the end; an invalid publish lag or `now`; a spike option out of range.                                                                                                                                                                                                                                                    |
| `WikipediaResponseError`                                                    | An answer without the expected page entry or item list: a failure, never a miss, and never cached. `provider` is `'wikipedia'`.                                                                                                                                                                                                                                                                            |
| `WikimediaApiError`                                                         | An Action API `error` body.                                                                                                                                                                                                                                                                                                                                                                                |
| `RateLimitError`, `HttpError`, `TimeoutError`, `NetworkError`, `ParseError` | From the Wikimedia client, unchanged.                                                                                                                                                                                                                                                                                                                                                                      |

A bad option is a `ConfigError` when the client is created and a `TypeError` or `RangeError` when
it is a call argument. `biography.cleanup` and `biography.introOnly` are not validated. Every
message this module throws starts with `wikipedia: `. Nothing is retried in this module. A
`RateLimitError` (HTTP 429 or 503, an Action API `ratelimited` or `maxlag` answer, or a request the
paused Wikimedia client did not send) carries `retryAfterMs` when the host named one or a pause is
running; wait at least that long before you call again.

## Unverified against the live API

Taken from the MediaWiki and Wikimedia documentation and not checked against a live response:

- the maximum of 1 200 for `exchars`, and what the API does with a larger value (it is sent as
  given);
- the page shape of `formatversion=2` and the `pageprops.disambiguation` key;
- the position of the truncation marker ("…") in an HTML extract;
- the class names of pronunciation elements (`IPA`, `IPA-label`);
- HTTP 404 for a title without pageview data, and `YYYYMMDD` `start`/`end` values answered with
  `YYYYMMDDHH` timestamps;
- that the pageview endpoint neither resolves redirects nor folds case, and that it leaves out
  days without views and the days before an article existed;
- that the monthly aggregate appears a day or two after a month closes and daily figures within
  two days (the two publish-lag defaults).

## Terms

- Licences: Wikipedia text is under
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/); a re-user shows a link to the
  article, a licence notice, and indicates modification (see
  [above](#attribution)). Pageview data is under
  [CC0](https://creativecommons.org/publicdomain/zero/1.0/).
- The Wikimedia
  [User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
  [API rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits) and
  [robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy) are the documents that cover
  these requests. What this library does about them: the Wikimedia client validates the format of
  the User-Agent and paces **one** client instance, with limits you can override (see
  [wikimedia](wikimedia.md)). It cannot see what other instances or processes send.
- Those documents refer high-volume or commercial users to Wikimedia Enterprise.
- This library is unofficial: not affiliated with, endorsed or sponsored by the Wikimedia
  Foundation. Wikipedia is a trademark of its owner. The MIT licence covers the library's code,
  not the data the APIs return.

## Exports

Everything `music-api-toolkit/wikipedia` exports; the root entry `music-api-toolkit` re-exports the
same names.

### Factory

- `createWikipediaClient`: `(config: WikipediaClientConfig) => WikipediaClient`; throws `ConfigError`.

### Client type

- `WikipediaClient`: the four methods `getBiography`, `getPageviews`, `getPageviewTotal`, `getPageviewSpike`.

### Config and option types

- `WikipediaClientConfig`: what the factory takes (`wikimedia`, `cache`, `logger`, `languages`, `biography`, `pageviews`, `ttl`, `staleOnError`, `onStale`, `now`).
- `WikipediaTtlConfig`: the four cache lifetimes in ms (`biographyMs`, `biographyMissMs`, `pageviewsMonthlyMs`, `pageviewsDailyMs`) and `maxStaleMs`.
- `WikipediaBiographyOptions`: how an extract is requested and cleaned (`maxChars`, `introOnly`, the length guards, `sentenceTerminators`, `closingMarks`, `cleanup`).
- `WikipediaBiographyCleanupRules`: language-specific clean-up data (`pronunciationWords`, `parentheticalWords`, `parentheticalPrefixes`, `transform`).
- `WikipediaCleanExtractOptions`: options of `cleanWikipediaBiographyExtract` (`rules`, `article`, `minLengthAfterSentenceTrim`, `sentenceTerminators`, `closingMarks`).
- `WikipediaReadOptions`: per-call `priority` and `refresh`, accepted by every method.
- `WikipediaRequestPriority`: `'high' | 'normal' | 'low'`.
- `WikipediaArticle`: one article in one edition, `{ lang, title }`.
- `WikipediaBiographyRequest`: `{ titles, languages? }` or one `WikipediaArticle`.
- `WikipediaPageviewDefaults`: `window`, `access`, `agent`, the two publish lags and `totalStore`.
- `WikipediaPageviewOptions`: `WikipediaPageviewDefaults` plus `WikipediaReadOptions` and a per-call `now`, for `getPageviews` and `getPageviewTotal`.
- `WikipediaPageviewWindow`: the window to read: `all-time`, `months`, `days` or `range`.
- `WikipediaPageviewAccess`: `'all-access' | 'desktop' | 'mobile-web' | 'mobile-app'`.
- `WikipediaPageviewAgent`: `'user' | 'all-agents' | 'spider' | 'automated'`.
- `WikipediaPageviewSpikeOptions`: the measure's periods and thresholds.
- `WikipediaPageviewSpikeReadOptions`: `WikipediaPageviewSpikeOptions` plus `WikipediaReadOptions`, `access`, `agent`, `leadInDays` and `now`, for `getPageviewSpike`.

### Result types

- `WikipediaBiography`: `text`, `lang`, `title`, `requestedTitle` and `attribution`.
- `WikipediaLicenseInfo`: `{ id, name, url }` of a licence, `id` being its SPDX identifier.
- `WikipediaPageviewSeries`: one article's series: `article`, `window`, `access`, `agent`, `points`, `total`.
- `WikipediaPageviewPoint`: `{ date, views }`, one day or month of a series.
- `WikipediaPageviewTotal`: `{ total, window, editions }`, the sum across articles.
- `WikipediaResolvedPageviewWindow`: `{ start, end, granularity }`, the window actually requested.
- `WikipediaPageviewSpike`: `{ recentDailyAverage, baselineDailyAverage, ratio, spiking }`.

### Helpers

- `wikipediaArticleUrl`: `(lang, title) => string`, the canonical article URL for an attribution link; spaces become underscores, `/` and `:` stay readable; `TypeError` for an invalid code or title.
- `cleanWikipediaBiographyExtract`: `(html, options?) => { text, truncated }`, the clean-up pipeline on its own.
- `mergeWikipediaCleanupRules`: `(...rules) => WikipediaBiographyCleanupRules`; concatenates the word lists, `transform`s run in argument order, `undefined` entries are skipped.
- `wikipediaEnBiographyCleanup`: opt-in rules for English articles (frozen).
- `wikipediaDeBiographyCleanup`: opt-in rules for German articles (frozen).
- `resolveWikipediaPageviewWindow`: `(window, now, lags?) => WikipediaResolvedPageviewWindow`; pure, all dates UTC; `RangeError` for an invalid window, `now` or lag.
- `measureWikipediaPageviewSpike`: `(series, options?) => WikipediaPageviewSpike | null`; the spike measure as a pure function.

### Constants

- `WIKIPEDIA_PAGEVIEWS_FIRST_DAY`: `'20150701'`, the first day per-article pageview data exists.
- `WIKIPEDIA_TEXT_LICENSE`: the `WikipediaLicenseInfo` of CC BY-SA 4.0 (`id: 'CC-BY-SA-4.0'`).
- `WIKIMEDIA_PAGEVIEWS_LICENSE`: the `WikipediaLicenseInfo` of CC0 (`id: 'CC0-1.0'`).

### Errors

- `WikipediaResponseError`: an answer that is no statement about the article asked for; extends the core `MusicApiError`.
