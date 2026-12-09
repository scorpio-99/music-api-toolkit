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
  biography: { cleanup: { en: enBiographyCleanup } },
});

// Titles by edition subdomain, as Wikidata sitelinks give them.
const titles = { en: 'Example Band', fr: 'Example Band (groupe)' };

const biography = await wikipedia.getBiography({ titles });
if (biography !== null) {
  console.log(biography.text);
  console.log(biography.attribution.articleUrl);
}

const articles = Object.entries(titles).map(([lang, title]) => ({ lang, title }));
const pageviews = await wikipedia.getPageviewTotal(articles);
console.log(pageviews.total, pageviews.window);

const spike = await wikipedia.getPageviewSpike(articles);
console.log(spike?.spiking ?? 'not enough data');
```

Pass the **same** Wikimedia client to this module and to the wikidata client; the limits are
counted per client instance (see [wikimedia](wikimedia.md)). A language code is the edition's
subdomain (`en`, `de`, `zh-min-nan`), not a Wikidata site id.

## Configuration

`createWikipediaClient(config)`:

| Option                 | Default                 | Meaning                                                                                      |
| ---------------------- | ----------------------- | -------------------------------------------------------------------------------------------- |
| `wikimedia`            | required                | The shared Wikimedia client.                                                                 |
| `cache`                | own in-memory cache     | A `Cache`, or `false` to store nothing (concurrent identical reads still share one request). |
| `logger`               | silent                  | `{ debug, warn }`.                                                                           |
| `languages`            | `['en']`                | Default language preference for `getBiography({ titles })`.                                  |
| `biography`            | see below               | `WikipediaBiographyOptions`.                                                                 |
| `pageviews`            | see below               | `WikipediaPageviewDefaults`.                                                                 |
| `ttl.biography`        | 7 days                  | Raw extract per article, hits.                                                               |
| `ttl.biographyMiss`    | same as `ttl.biography` | Missing page, disambiguation page, empty extract.                                            |
| `ttl.pageviewsMonthly` | 7 days                  | Monthly pageview series.                                                                     |
| `ttl.pageviewsDaily`   | 1 day                   | Daily pageview series.                                                                       |
| `now`                  | `Date.now`              | Clock for the pageview windows, for tests and deterministic windows.                         |

Every method takes `WikipediaRequestOptions`:

| Option     | Default    | Meaning                                           |
| ---------- | ---------- | ------------------------------------------------- |
| `priority` | `'normal'` | `'high'` for a read a person is waiting on.       |
| `refresh`  | `false`    | Skip the cache read; the result is still written. |

## Biography

`getBiography(request, options?)` takes either `{ titles, languages? }` or exactly one article
`{ lang, title }` (no fallback).

With `titles`, the languages are tried in preference order (`request.languages`, else the
client's `languages`). Languages without an entry in `titles` are skipped; entries not in the list
are never read. The first language whose cleaned text is at least `preferredLength` long wins.
Shorter texts are kept as candidates while the walk continues, and the longest candidate wins if
no language reaches the preferred length. At most one request per language tried.

It resolves `null` when no preferred language yields a biography: no title, page missing, a
disambiguation page, or a text under `minLength`. It **rejects** when a request it needed failed.
It never answers with a later language because an earlier one failed: the result would then flip
between calls.

`biography` options (`WikipediaBiographyOptions`):

| Option                       | Default              | Meaning                                                                                                             |
| ---------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `maxChars`                   | `1200`               | Characters requested from the extract API (`exchars`).                                                              |
| `introOnly`                  | `false`              | Only the lead section. Off by default: on some editions the lead is a one-sentence stub.                            |
| `minLength`                  | `40`                 | A cleaned text shorter than this is no biography (stub, shell page).                                                |
| `preferredLength`            | `120`                | A cleaned text at least this long ends the language walk.                                                           |
| `minLengthAfterSentenceTrim` | `120`                | A text that does not end on a sentence is cut back to the last one, unless fewer characters than this would remain. |
| `sentenceTerminators`        | `. ! ? 。 ！ ？ । ۔` | Characters that end a sentence.                                                                                     |
| `cleanup`                    | none                 | Language-specific rules keyed by language code; `'*'` applies to every language.                                    |

### The result

| Field                    | Meaning                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| `text`                   | Plain text: no markup, entities decoded. **Not HTML-safe**: escape it before putting it into HTML. |
| `lang`                   | The edition the text comes from.                                                                   |
| `title`                  | The article's canonical title after redirects; may differ from the requested one.                  |
| `requestedTitle`         | The title you passed.                                                                              |
| `attribution.source`     | `'Wikipedia'`.                                                                                     |
| `attribution.articleUrl` | The link target for the attribution.                                                               |
| `attribution.license`    | `WIKIPEDIA_TEXT_LICENSE`: `{ id: 'CC-BY-SA-4.0', name, url }`.                                     |
| `attribution.modified`   | Always `true`: an extract has its markup, headings and pronunciation aids removed.                 |
| `attribution.truncated`  | The text is shorter than the article: cut at `maxChars`, or trimmed back to a sentence end.        |

### Clean-up

The neutral pipeline always runs: elements with the class `IPA` and headings are removed, tags
are stripped and entities decoded, `/…/` and `[…]` groups that hold phonetic characters are
removed, and the text is brought to end on a sentence.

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

| Rule                    | Effect                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------- |
| `pronunciationWords`    | Words that mark a pronunciation aid, in an element's `title` attribute and in a leftover label. |
| `parentheticalWords`    | A parenthetical containing one of these words is removed whole.                                 |
| `parentheticalPrefixes` | A parenthetical starting with one of these strings is removed whole.                            |
| `transform`             | Runs last on the finished plain text, before the length guards. Must be pure.                   |

Words are matched case-insensitively as whole words. `cleanBiographyExtract(html, options?)` is
the pipeline on its own, for testing your rules.

## Your attribution duty

Wikipedia text is licensed under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). If you show the biography, you
must show with it:

1. a **link to the article** (`attribution.articleUrl`);
2. the **licence**, named and linked (`attribution.license`);
3. a note that the **text was changed**. An extract is always an adaptation
   (`attribution.modified`), and a shortened one should say so (`attribution.truncated`).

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

| Method                                 | Returns                                         | Notes                                                                                           |
| -------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `getPageviews(article, options?)`      | `WikipediaPageviewSeries`: `points` and `total` | HTTP 404 ("no data for this title") is a series with `total: 0`; every other failure rejects.   |
| `getPageviewTotal(articles, options?)` | `{ total, window, editions }`                   | The sum over exactly the articles passed, de-duplicated. If any edition fails the call rejects. |
| `getPageviewSpike(articles, options?)` | `WikipediaPageviewSpike \| null`                | See [Spike measure](#spike-measure).                                                            |

Which editions to sum is your choice: pass the articles you want counted. There is no partial
sum: a total that silently lacks an edition would understate the figure and then be cached.

`pageviews` defaults (`WikipediaPageviewDefaults`), each overridable per call:

| Option                | Default                | Meaning                                                              |
| --------------------- | ---------------------- | -------------------------------------------------------------------- |
| `window`              | `{ kind: 'all-time' }` | See below.                                                           |
| `access`              | `'all-access'`         | `'all-access'`, `'desktop'`, `'mobile-web'` or `'mobile-app'`.       |
| `agent`               | `'user'`               | `'user'`, `'all-agents'`, `'spider'` or `'automated'`.               |
| `monthPublishLagDays` | `3`                    | Days into a month before the previous month counts as published.     |
| `dayPublishLagDays`   | `2`                    | Days before today that the newest daily figure is assumed published. |

Windows (`WikipediaPageviewWindow`):

| Window                                       | Covers                                                                   | Granularity |
| -------------------------------------------- | ------------------------------------------------------------------------ | ----------- |
| `{ kind: 'all-time' }`                       | From `PAGEVIEWS_FIRST_DAY` to the end of the last full, published month. | monthly     |
| `{ kind: 'months', count }`                  | The last `count` full months.                                            | monthly     |
| `{ kind: 'days', count }`                    | The last `count` published days.                                         | daily       |
| `{ kind: 'range', start, end, granularity }` | Explicit, inclusive, `YYYYMMDD` in UTC.                                  | as given    |

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import { createWikipediaClient, resolvePageviewWindow } from 'music-api-toolkit/wikipedia';

const wikimedia = createWikimediaClient({ userAgent: 'my-app/1.0.0 (https://example.org/contact)' });
const wikipedia = createWikipediaClient({ wikimedia });

const lastYear = await wikipedia.getPageviews(
  { lang: 'en', title: 'Example Band' },
  { window: { kind: 'months', count: 12 } },
);
console.log(lastYear.total, lastYear.points.length);

// The window a call would use, without a request:
console.log(resolvePageviewWindow({ kind: 'all-time' }, Date.now()));
```

Behaviour and the rule behind it:

- **Full, published months only.** The running month is partial, and the aggregate of the month
  just closed appears a day or two late. Read too early it yields a short series that would then
  be cached, so monthly windows end on the last full month once `monthPublishLagDays` have passed.
- **One request at a time.** The pageviews endpoints run in the Wikimedia client's metrics lane,
  serially: the Analytics API documentation asks a client to wait for each answer before sending
  the next. A total over _n_ editions costs _n_ requests in a row, at least 250 ms apart.
- **The first failure ends the loop.** The remaining requests are not sent.
- **`points` may have gaps.** Only buckets the API returned are listed; a day or month without
  views may be absent.

## Spike measure

`getPageviewSpike(articles, options?)` reads a daily window of `recentDays + baselineDays` for the
articles and compares the two periods. `measurePageviewSpike(series, options?)` is the same
measure as a pure function over daily series you already hold.

| Option                  | Default | Meaning                                                                 |
| ----------------------- | ------- | ----------------------------------------------------------------------- |
| `recentDays`            | `7`     | Length of the recent period.                                            |
| `baselineDays`          | `53`    | Length of the baseline period before it.                                |
| `minRatio`              | `2.5`   | Recent daily average divided by baseline daily average needed to spike. |
| `minRecentDailyAverage` | `50`    | A recent daily average below this never counts as a spike.              |
| `minDaysWithData`       | `30`    | Fewer days with data than this in the measured periods: no judgement.   |

The result is `{ recentDailyAverage, baselineDailyAverage, ratio, spiking }`, or `null` when
there is not enough data to judge. The editions are summed per calendar date (the API leaves out
days without views, so two series of one window can differ in length), and the averages divide by
the length of the period, not by the number of days with data. The defaults are a starting point,
not a calibrated threshold.

## Other exports

| Export                                                  | Does                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `articleUrl(lang, title)`                               | The canonical article URL, for an attribution link. `TypeError` for an invalid code or an empty title. |
| `cleanBiographyExtract(html, opts?)`                    | The clean-up pipeline on its own: `{ text, truncated }`.                                               |
| `mergeCleanupRules(...rules)`                           | Concatenates rule lists; `transform`s run in argument order.                                           |
| `resolvePageviewWindow(window, now, lags?)`             | The request window for a window at an instant. Pure; all dates UTC.                                    |
| `measurePageviewSpike(series, opts?)`                   | The spike measure as a pure function.                                                                  |
| `WIKIPEDIA_TEXT_LICENSE`, `WIKIMEDIA_PAGEVIEWS_LICENSE` | `{ id, name, url }` of the two licences.                                                               |
| `PAGEVIEWS_FIRST_DAY`                                   | `'20150701'`.                                                                                          |

## Caching

- The **raw** extract is cached per article, `maxChars` and `introOnly`; the clean-up runs on
  every call, so changed rules take effect at once.
- A missing page, a disambiguation page and an empty extract are cached as a miss
  (`ttl.biographyMiss`).
- Pageview series are cached per article, window, access and agent; a series with `total: 0` from
  a 404 is cached like any other.
- A failure is never cached. A read that fails after its entry has expired can be answered from
  the older stored copy (see [core](core.md#the-cache-contract)); a stored miss never is.

## Errors

| Error                                                                       | When                                                                                |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `ConfigError`                                                               | Creating a client without `wikimedia` or with an invalid option.                    |
| `TypeError`                                                                 | An invalid language code, title, access or agent; a spike series that is not daily. |
| `RangeError`                                                                | A window with a count below 1, a malformed date, or a start after the end.          |
| `WikipediaResponseError`                                                    | An answer without the expected page entry or item list: a failure, never a miss.    |
| `WikimediaApiError`                                                         | An Action API `error` body.                                                         |
| `RateLimitError`, `HttpError`, `TimeoutError`, `NetworkError`, `ParseError` | From the Wikimedia client, unchanged.                                               |

Nothing is retried in this module. A `RateLimitError` carries `retryAfterMs` when the host named
one; wait at least that long before you call again.

## Unverified against the live API

Taken from the MediaWiki and Wikimedia documentation and not checked against a live response:

- the maximum of 1 200 for `exchars`, and what the API does with a larger value (it is sent as
  given);
- the page shape of `formatversion=2` and the `pageprops.disambiguation` key;
- the position of the truncation marker ("…") in an HTML extract;
- `class="IPA"` as the exact class token on pronunciation elements;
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
