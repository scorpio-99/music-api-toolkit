# wikipedia

```ts
import { createWikipediaClient } from 'music-api-toolkit/wikipedia';
```

Three things, for article titles you already hold:

- a **biography extract** as plain text, with the data its attribution needs;
- **pageviews** of one article, or summed across language editions: a popularity figure that
  needs no API key;
- a **spike measure**: are the last days unusually busy compared with the weeks before?

The module never searches by name. Pageviews neither resolve redirects nor fold case, so a
guessed title yields a confidently wrong number. Take the titles from Wikidata sitelinks: the
[identity bridge](identity.md) returns them as `links.titles`, the [wikidata](wikidata.md) client
as `getSitelinks`.

## Usage

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import { createWikipediaClient, enBiographyCleanup } from 'music-api-toolkit/wikipedia';

const wikimedia = createWikimediaClient({
  userAgent: 'my-app/1.0.0 (https://example.org/contact)',
});
const wikipedia = createWikipediaClient({
  wikimedia,
  languages: ['en', 'fr'],
  biography: { cleanup: { en: enBiographyCleanup }, minLengthAfterSentenceTrim: 122 },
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
counted per client instance (see [wikimedia](wikimedia.md)). A language code is the edition's
subdomain (`en`, `de`, `zh-min-nan`), not a Wikidata site id.

## Configuration

`createWikipediaClient(config)`:

| Option                   | Default                   | Meaning                                                                                      |
| ------------------------ | ------------------------- | -------------------------------------------------------------------------------------------- |
| `wikimedia`              | required                  | The shared Wikimedia client.                                                                 |
| `cache`                  | own in-memory cache       | A `Cache`, or `false` to store nothing (concurrent identical reads still share one request). |
| `logger`                 | silent                    | `{ debug, warn }`.                                                                           |
| `languages`              | `['en']`                  | Default language preference for `getBiography({ titles })`.                                  |
| `biography`              | see below                 | `WikipediaBiographyOptions`.                                                                 |
| `pageviews`              | see below                 | `WikipediaPageviewDefaults`.                                                                 |
| `ttl.biographyMs`        | 7 days                    | Raw extract per article, hits.                                                               |
| `ttl.biographyMissMs`    | same as `ttl.biographyMs` | Missing page, invalid title, disambiguation page, empty extract.                             |
| `ttl.pageviewsMonthlyMs` | 7 days                    | Monthly pageview series.                                                                     |
| `ttl.pageviewsDailyMs`   | 1 day                     | Daily pageview series.                                                                       |
| `now`                    | `Date.now`                | Clock for the pageview windows, for tests and deterministic windows.                         |

Every method takes `WikipediaRequestOptions`:

| Option     | Default    | Meaning                                                                                                                                           |
| ---------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `priority` | `'normal'` | `WikipediaRequestPriority`: `'high'` for a read a person is waiting on, `'normal'`, or `'low'` for background work. Passed to the Wikimedia gate. |
| `refresh`  | `false`    | Go to the network instead of answering from the cache; the result is written. If the request fails, the call rejects.                             |

## Biography

`getBiography(request, options?)` takes either `{ titles, languages? }` or exactly one article
`{ lang, title }` (no fallback).

With `titles`, the languages are tried in preference order (`request.languages`, else the
client's `languages`). Languages without an entry in `titles` are skipped; entries not in the list
are never read. The first language whose cleaned text is at least `preferredLength` long wins.
Shorter texts are kept as candidates while the walk continues, and the longest candidate wins if
no language reaches the preferred length. At most one request per language tried.

It resolves `null` when no preferred language yields a biography: no title, page missing, a title
the edition calls invalid, a disambiguation page, or a cleaned text that is empty or under
`minLength`. It **rejects** when a request it needed failed. It never answers with a later
language because an earlier one failed (the result would then flip between calls), and never with
a stored copy in place of the failure. An invalid language code or title rejects with `TypeError`
before the first request.

`biography` options (`WikipediaBiographyOptions`):

| Option                       | Default              | Meaning                                                                                                                         |
| ---------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `maxChars`                   | `1200`               | Characters requested from the extract API (`exchars`). A whole number of at least 1; a larger value than 1200 is sent as given. |
| `introOnly`                  | `false`              | Only the lead section. Off by default: on some editions the lead is a one-sentence stub.                                        |
| `minLength`                  | `40`                 | A cleaned text shorter than this is no biography (stub, shell page). An empty text is none whatever the value, `0` included.    |
| `preferredLength`            | `120`                | A cleaned text at least this long ends the language walk.                                                                       |
| `minLengthAfterSentenceTrim` | `122`                | A text that does not end on a sentence is cut back to the last one, unless fewer characters than this would remain.             |
| `sentenceTerminators`        | `. ! ? 。 ！ ？ । ۔` | Characters that end a sentence.                                                                                                 |
| `cleanup`                    | none                 | Language-specific rules keyed by language code; `'*'` applies to every language and is merged with the language's own entry.    |

### The result

| Field                    | Meaning                                                                                                                                                                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`                   | Plain text: no markup, entities decoded. **Not HTML-safe**: escape it before putting it into HTML.                                                                                                                         |
| `lang`                   | The edition the text comes from.                                                                                                                                                                                           |
| `title`                  | The article's canonical title after redirects; may differ from the requested one.                                                                                                                                          |
| `requestedTitle`         | The title you passed.                                                                                                                                                                                                      |
| `attribution.source`     | `'Wikipedia'`.                                                                                                                                                                                                             |
| `attribution.articleUrl` | The link target for the attribution.                                                                                                                                                                                       |
| `attribution.license`    | `WIKIPEDIA_TEXT_LICENSE`: `{ id: 'CC-BY-SA-4.0', name, url }`.                                                                                                                                                             |
| `attribution.modified`   | Always `true`: an extract has its markup, headings and pronunciation aids removed.                                                                                                                                         |
| `attribution.truncated`  | The text is shorter than the article: the API cut it at `maxChars`, the clean-up trimmed it back to a sentence end or dropped a cut-off parenthetical, or only the lead section was read (always `true` with `introOnly`). |

### Clean-up

The neutral pipeline always runs, in this order:

1. HTML comments, headings and elements with a pronunciation class are removed, content included.
   A pronunciation class is `IPA` or a class with `IPA` as one of its hyphen-separated parts
   (`IPA-label`), in any letter case.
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

What no markup identifies is language-specific, so it is opt-in. Two rule sets ship:

| Preset               | Removes                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------- |
| `enBiographyCleanup` | Respelling aids ("pronunciation") and the "(born …)" clause.                                  |
| `deBiographyCleanup` | "Aussprache" aids, the "(\* 4. April 1998 in …)" birth convention and the legal-name clauses. |

Rules for another language are data, not regular expressions:

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import {
  createWikipediaClient,
  deBiographyCleanup,
  enBiographyCleanup,
  mergeCleanupRules,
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
      en: enBiographyCleanup,
      de: mergeCleanupRules(deBiographyCleanup, { parentheticalWords: ['genannt'] }),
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
| `transform`             | Runs last on the finished plain text, before the length guards (`minLength`, `preferredLength`). Receives `(text, article)`. Must be pure.                                              |

Words are matched case-insensitively as whole words. `cleanBiographyExtract(html, options?)` is
the pipeline on its own, for testing your rules; its options are `rules`, `article` (handed to
`transform`), `minLengthAfterSentenceTrim` and `sentenceTerminators`. It applies no `minLength`:
an extract with nothing left comes back as an empty `text`, which `getBiography` treats as no
biography.

## Your attribution duty

Wikipedia text is licensed under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). If you show the biography, you
must show with it:

1. a **link to the article** (`attribution.articleUrl`);
2. the **licence**, named and linked (`attribution.license`);
3. a note that the **text was changed**. An extract is always an adaptation
   (`attribution.modified`), and a shortened one is a modification to indicate as well
   (`attribution.truncated`).

A ready credit line:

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

Further points:

- **Share-alike.** If you adapt the text further and distribute it, your adaptation is under the
  same licence.
- **Storing the text.** Keep the attribution fields with it.
- **Other editions.** The credit line belongs to the article the text came from (`biography.lang`
  and `biography.title`), not to the one you asked for first.
- The library provides the data; showing the notice is your responsibility. This is not legal
  advice.

Pageview figures are CC0 (`WIKIMEDIA_PAGEVIEWS_LICENSE`): no attribution is required, though
naming the source is good practice.

## Pageviews

What the number is: requests for an article, by default from human readers on all platforms
(`agent: 'user'`, `access: 'all-access'`), since 1 July 2015 (`PAGEVIEWS_FIRST_DAY`). It is not a
count of people and not a follower figure. The data is kept per title: an article that was renamed
counts from its current title.

| Method                                 | Returns                                                                                 | Notes                                                                                                                                              |
| -------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getPageviews(article, options?)`      | `WikipediaPageviewSeries`: `article`, `window`, `access`, `agent`, `points` and `total` | HTTP 404 ("no data for this title") is a series with `total: 0`; every other failure rejects.                                                      |
| `getPageviewTotal(articles, options?)` | `{ total, window, editions }`                                                           | The sum over exactly the articles passed, de-duplicated. If any edition fails the call rejects. An empty list is a total of `0` without a request. |
| `getPageviewSpike(articles, options?)` | `WikipediaPageviewSpike \| null`                                                        | See [Spike measure](#spike-measure).                                                                                                               |

Which editions to sum is your choice: pass the articles you want counted. There is no partial
sum: a total that silently lacks an edition would understate the figure. Every edition of one call
shares one window, resolved once when the call starts.

`pageviews` defaults (`WikipediaPageviewDefaults`), each overridable per call:

| Option                | Default                | Meaning                                                                                   |
| --------------------- | ---------------------- | ----------------------------------------------------------------------------------------- |
| `window`              | `{ kind: 'all-time' }` | See below.                                                                                |
| `access`              | `'all-access'`         | `WikipediaPageviewAccess`: `'all-access'`, `'desktop'`, `'mobile-web'` or `'mobile-app'`. |
| `agent`               | `'user'`               | `WikipediaPageviewAgent`: `'user'`, `'all-agents'`, `'spider'` or `'automated'`.          |
| `monthPublishLagDays` | `3`                    | Days into a month before the previous month counts as published.                          |
| `dayPublishLagDays`   | `2`                    | Days before today that the newest daily figure is assumed published.                      |

Windows (`WikipediaPageviewWindow`):

| Window                                       | Covers                                                                                                                                                     | Granularity |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `{ kind: 'all-time' }`                       | From `PAGEVIEWS_FIRST_DAY` to the end of the last full, published month.                                                                                   | monthly     |
| `{ kind: 'months', count }`                  | The last `count` full months.                                                                                                                              | monthly     |
| `{ kind: 'days', count }`                    | The last `count` published days.                                                                                                                           | daily       |
| `{ kind: 'range', start, end, granularity }` | Explicit, inclusive, `YYYYMMDD` in UTC; a start before `PAGEVIEWS_FIRST_DAY` is moved to it. For monthly granularity pass first-of-month and end-of-month. | as given    |

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import {
  createWikipediaClient,
  measurePageviewSpike,
  resolvePageviewWindow,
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
  { window: { kind: 'days', count: 60 }, access, agent, refresh: true },
);

// The spike measure over series you hold; `null` without a full baseline.
const spike = measurePageviewSpike([daily], { recentDays: 7, baselineDays: 53 });
console.log(spike === null ? 'not enough data' : spike.spiking);

// The window a call would use, without a request:
console.log(resolvePageviewWindow({ kind: 'all-time' }, Date.now(), { monthPublishLagDays: 3 }));
```

Behaviour and the rule behind it:

- **Full, published months only.** The running month is partial, and the aggregate of the month
  just closed appears a day or two late. Read too early it yields a short series that would then
  be cached, so monthly windows end on the last full month once `monthPublishLagDays` have passed.
- **One request at a time.** The pageviews endpoints run in the Wikimedia client's metrics lane,
  serially: the Analytics API documentation asks a client to wait for each answer before sending
  the next. A total over _n_ editions costs _n_ requests in a row, at least 250 ms apart.
- **The first failure ends the loop.** The remaining requests are not sent; the editions already
  answered stay cached.
- **No stored copy answers a failure.** A failed read rejects, with or without `refresh`: an old
  series in place of the failure would enter a sum as if it were the figure asked for.
- **`points` may have gaps.** Only buckets the API returned are listed; a day or month without
  views may be absent.

## Spike measure

`getPageviewSpike(articles, options?)` reads a daily window of `recentDays + baselineDays` for the
articles and compares the two periods. `access` and `agent` in its options
(`WikipediaPageviewSpikeReadOptions`) pick the traffic counted for this call, like on the other
pageview reads, and are part of each series' cache key; without them the client's defaults apply.
The publishing lag is the client's `dayPublishLagDays`. `measurePageviewSpike(series, options?)` is the same measure as a pure function over
daily series of one window that you already hold.

| Option                  | Default | Meaning                                                                                  |
| ----------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `recentDays`            | `7`     | Length of the recent period.                                                             |
| `baselineDays`          | `53`    | Length of the baseline period before it. The whole period must be there to compare with. |
| `minRatio`              | `2.5`   | Recent daily average divided by baseline daily average needed to spike.                  |
| `minRecentDailyAverage` | `50`    | A recent daily average below this never counts as a spike.                               |
| `minDaysWithData`       | `30`    | Fewer dates with data than this in the two periods: no judgement.                        |

The result is `{ recentDailyAverage, baselineDailyAverage, ratio, spiking }`. `ratio` is `null`
when the baseline average is 0, and such a result never spikes. The editions are summed per
calendar date (the API leaves out days without views, so two series of one window can differ in
length), a date no series reports counts as 0 views, and the averages divide by the length of the
period, not by the number of days with data.

The measure returns `null`, no judgement, when there is no full baseline to compare with:

- no article or no series was passed;
- the window holds fewer days than `recentDays + baselineDays`;
- no series reports a date on or before the baseline's first day. The days before a young article
  existed are absent too, and counted as zeros they would thin its baseline until an ordinary week
  looks like a spike. With a window of exactly both periods, as `getPageviewSpike` reads it, that
  means data on the baseline's first day; a longer window passed to `measurePageviewSpike` may
  carry that proof in front of the baseline;
- fewer than `minDaysWithData` dates of the two periods carry data.

The defaults are a starting point, not a calibrated threshold.

## Other exports

| Export                                                  | Does                                                                                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `articleUrl(lang, title)`                               | The canonical article URL, for an attribution link. `TypeError` for an invalid code or title.                                                             |
| `cleanBiographyExtract(html, opts?)`                    | The clean-up pipeline on its own: `{ text, truncated }`.                                                                                                  |
| `mergeCleanupRules(...rules)`                           | Concatenates rule lists; `transform`s run in argument order.                                                                                              |
| `resolvePageviewWindow(window, now, lags?)`             | The request window (`WikipediaResolvedPageviewWindow`) for a window at an instant. Pure; all dates UTC. `RangeError` for an invalid window, `now` or lag. |
| `measurePageviewSpike(series, opts?)`                   | The spike measure as a pure function; `null` without enough data.                                                                                         |
| `WIKIPEDIA_TEXT_LICENSE`, `WIKIMEDIA_PAGEVIEWS_LICENSE` | `{ id, name, url }` of the two licences.                                                                                                                  |
| `PAGEVIEWS_FIRST_DAY`                                   | `'20150701'`.                                                                                                                                             |

## Caching

- The **raw** extract is cached per article, `maxChars` and `introOnly`; the clean-up runs on
  every call, so changed rules take effect at once.
- A missing page, an invalid title, a disambiguation page and an empty extract are cached as a
  miss (`ttl.biographyMissMs`).
- Pageview series are cached per article, resolved window, access and agent; a series with
  `total: 0` from a 404 is cached like any other. The resolved window is part of the key, so a new
  month or day starts a new entry by itself.
- `refresh: true` goes to the network and writes the result. A failed refresh rejects.
- A failure is never cached, and no read of this module is answered from a stored copy in place
  of a failure, with or without `refresh`: every key is wrapped with `neverStale` (see
  [core](core.md#the-cache-contract)). An old text or figure handed out instead of the error could
  not be told from a current one.

## Errors

| Error                                                                       | When                                                                                                                                                                                                      |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                                                               | Creating a client without `wikimedia` or with an invalid option (language, biography option, pageview default, `ttl` field, `now`). `provider` is `'wikipedia'`.                                          |
| `TypeError`                                                                 | A call with an invalid language code, title, access or agent, or with `articles` that is not an array; a spike series that is not daily or whose window differs from the first one's. Before any request. |
| `RangeError`                                                                | A window with a count below 1, a malformed date or granularity, or a start after the end; an invalid publish lag; a spike option out of range.                                                            |
| `WikipediaResponseError`                                                    | An answer without the expected page entry or item list: a failure, never a miss.                                                                                                                          |
| `WikimediaApiError`                                                         | An Action API `error` body.                                                                                                                                                                               |
| `RateLimitError`, `HttpError`, `TimeoutError`, `NetworkError`, `ParseError` | From the Wikimedia client, unchanged.                                                                                                                                                                     |

A bad option is a `ConfigError` when the client is created and a `TypeError` or `RangeError` when
it is a call argument. Nothing is retried in this module. A `RateLimitError` (HTTP 429 or 503, or
a request the paused Wikimedia client did not send) carries `retryAfterMs` when the host named one
or a pause is running; wait at least that long before you call again.

## Unverified against the live API

Taken from the MediaWiki and Wikimedia documentation and not checked against a live response:

- the maximum of 1 200 for `exchars`, and what the API does with a larger value (it is sent as
  given);
- the page shape of `formatversion=2` and the `pageprops.disambiguation` key;
- the position of the truncation marker ("…") in an HTML extract;
- the class names of pronunciation elements (`IPA`, `IPA-label`);
- HTTP 404 for a title without pageview data, and `YYYYMMDD` `start`/`end` values answered with
  `YYYYMMDDHH` timestamps.

## Terms

- Wikipedia text: [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), with the
  attribution duty above. Pageview data:
  [CC0](https://creativecommons.org/publicdomain/zero/1.0/).
- The Wikimedia [User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
  [rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits) and
  [robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy) apply to every request; the
  Wikimedia client enforces them.
- High-volume and commercial users are referred to Wikimedia Enterprise.
- This library is not affiliated with or endorsed by the Wikimedia Foundation.
