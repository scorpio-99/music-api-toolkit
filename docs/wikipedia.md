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

The module sends every request through a [Wikimedia client](wikimedia.md) and reads language
codes through that module's edition table (`wikipediaEditionSubdomain`,
`wikipediaEditionLanguage`, exported by `music-api-toolkit/wikimedia`); it has no `fetch` or
`userAgent` option of its own.

The names this page uses from core (errors and their guards, `Cache`, `Logger`,
`RequestPriority`, `QueueTicket`, `StaleAnswerEvent`, …) are documented in [core.md](core.md); the
root entry exports them too.

Contents:

- [Usage](#usage)
- [Configuration](#configuration)
- [Methods](#methods)
- [Biography](#biography)
- [Attribution](#attribution)
- [Pageviews](#pageviews)
- [Spike measure](#spike-measure)
- [Caching](#caching)
- [Errors](#errors)
- [Known limitations](#known-limitations)
- [Unverified against the live API](#unverified-against-the-live-api)
- [Terms](#terms)
- [Exports](#exports)

## Usage

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import { createWikipediaClient, WIKIPEDIA_EN_BIOGRAPHY_CLEANUP } from 'music-api-toolkit/wikipedia';

const wikimedia = createWikimediaClient({
  userAgent: 'my-app/1.0.0 (https://example.org/contact)',
});
const wikipedia = createWikipediaClient({
  wikimedia,
  languages: ['en', 'fr'],
  biography: { cleanup: { en: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP } },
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

const pageviews = await wikipedia.getPageviewTotal({ titles });
console.log(pageviews.total, pageviews.window);

const spike = await wikipedia.getPageviewSpike({ titles }, { priority: 'low' });
console.log(spike?.spiking ?? 'not enough data');
```

Pass the **same** Wikimedia client to this module and to the wikidata client: the limits are
counted per client instance (see [wikimedia](wikimedia.md)).

### Language codes

A language code is the edition's **subdomain** (`en`, `de`, `zh-min-nan`), not a Wikidata site id
(`zh_min_nanwiki`) and not uppercase: it becomes part of a host name, and anything but the code
form is rejected. Two codes name an edition that is served under another subdomain and are read
as that subdomain everywhere a code is accepted (`languages`, `titles` keys, `cleanup` keys, an
article's `language`): `nb` as `no` and `be-x-old` as `be-tarask`. Every result carries the
subdomain as `language`, so a read asked with `nb` answers with `language: 'no'`. Where both forms
are present in one table (`titles`, `cleanup`), the subdomain's own entry wins and the other is
skipped.

Titles are trimmed, read in their space form (underscores and spaces are equivalent), brought to
Unicode NFC, and stripped of the invisible bidi controls (left-to-right and right-to-left marks,
embeddings, overrides) that copy and paste leaves around a right-to-left title. An empty title, a
title with `|`, `#`, `<`, `>`, `[`, `]`, `{`, `}` or a control character, and a title that is not
valid UTF-16 text reject with `TypeError`.

## Configuration

`createWikipediaClient(config)` takes a `WikipediaClientConfig`:

| Option         | Default                     | Meaning                                                                                                                                                                                                    |
| -------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wikimedia`    | required                    | The shared Wikimedia client, from `createWikimediaClient` (`music-api-toolkit/wikimedia`). Every request of this module goes through it.                                                                   |
| `cache`        | own in-memory cache         | A `Cache`, or `false` to store nothing (concurrent identical reads still share one request). The own cache keeps a copy no longer than `ttl.maxStaleMs`.                                                   |
| `logger`       | silent                      | A `Logger` (`{ debug, warn }`). A logger that throws or rejects never fails a read.                                                                                                                        |
| `languages`    | `['en']`                    | Language preference for `getBiography({ titles })`, in order. A non-empty array of edition codes; a repeated edition counts once.                                                                          |
| `biography`    | see [Biography](#biography) | `WikipediaBiographyOptions`. Fixed per client.                                                                                                                                                             |
| `pageviews`    | see [Pageviews](#pageviews) | `WikipediaPageviewDefaults`: the window and the traffic a pageview read counts unless the call says otherwise. A malformed window or an unknown `access`, `agent` or `totalStore` is a `ConfigError` here. |
| `ttl`          | see below                   | `WikipediaTtlConfig`: the cache lifetimes, each field optional.                                                                                                                                            |
| `staleOnError` | `'never'`                   | `'never' \| 'reads' \| 'reads-and-refresh'` (`StaleOnError`): whether a read whose request failed may be answered from an older stored copy. See [Caching](#caching).                                      |
| `onStale`      | none                        | `(event: StaleAnswerEvent) => unknown`, called every time a read is answered from an older copy because its request failed. What it throws or rejects with is dropped.                                     |
| `now`          | `Date.now`                  | Clock for the pageview windows, for tests and deterministic windows. Returns epoch milliseconds; read once per call.                                                                                       |

`ttl` fields (`WikipediaTtlConfig`), in milliseconds:

| Field                | Default                   | Meaning                                                                                                                                             |
| -------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `biographyMs`        | 7 days                    | Raw extract per article, hits.                                                                                                                      |
| `biographyMissMs`    | same as `ttl.biographyMs` | Missing page, invalid title, disambiguation page, empty extract. Lower it to see a newly written article sooner.                                    |
| `pageviewsMonthlyMs` | 7 days                    | Monthly pageview series (and monthly totals stored alone).                                                                                          |
| `pageviewsDailyMs`   | 1 day                     | Daily pageview series (and daily totals stored alone).                                                                                              |
| `maxStaleMs`         | 30 days                   | How old a stored copy may be to answer a failed read, measured from when it was stored; read only when `staleOnError` is not `'never'`. `0`: never. |

Every `ttl` field is a non-negative number. For a read lifetime, `0` means "fetched, never
stored" (concurrent identical reads still share one request). `null` in any `ttl` field, in a
numeric option or in `languages` is a `ConfigError`; leave a field out for its default.

Every method takes `WikipediaReadOptions` (the pageview methods take them together with their own
options):

- `priority` (default: `'normal'`): `RequestPriority`: `'high'` for a read a person is waiting on,
  `'normal'`, or `'low'` for background work. Passed to the Wikimedia client.
- `refresh` (default: `false`): Go to the network instead of answering from the cache; the result is
  written. If the request fails, the call rejects (unless `staleOnError` is `'reads-and-refresh'`).
- `ticket` (default: a new ticket per call): A `QueueTicket` (from `createQueueTicket`) handed to
  every request of the call, so within its priority the call keeps its place in the Wikimedia
  client's queue between its editions. Pass one to group several calls. Anything else: `TypeError`.
- `maxQueueMs` (default: the Wikimedia client's setting): The longest each request of the call may
  wait for its turn before it is sent; one that waits longer rejects with `TimeoutError`
  (`queued: true`) unsent, and so does the call. A positive number or `false` (no bound);
  `RangeError` otherwise.

The request timeout is the Wikimedia client's `timeoutMs`; this module has no per-call timeout.
`ticket` and `maxQueueMs` are checked when the call is made, also for a call the cache answers.

## Methods

| Method                                 | Resolves                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------- |
| `getBiography(request, options?)`      | `WikipediaBiography \| null`: see [Biography](#biography).                                   |
| `getPageviews(article, options?)`      | `WikipediaPageviewSeries`: one article's views over one window. See [Pageviews](#pageviews). |
| `getPageviewTotal(articles, options?)` | `WikipediaPageviewTotal`: the sum over the articles passed. See [Pageviews](#pageviews).     |
| `getPageviewSpike(articles, options?)` | `WikipediaPageviewSpike \| null`: see [Spike measure](#spike-measure).                       |

`articles` is a list of `WikipediaArticle` (`{ language, title }`) or a `WikipediaTitles` object
`{ titles }`, the shape `getBiography` and the identity bridge use: every entry of `titles` is one
article, in key order.

## Biography

`getBiography(request, options?)` takes a `WikipediaBiographyRequest`: either
`{ titles, languages? }` or exactly one `WikipediaArticle` `{ language, title }` (no fallback). It
resolves a `WikipediaBiography` or `null`.

With `titles`, the languages are tried in preference order (`request.languages`, else the
client's `languages`). Languages without an entry in `titles` are skipped; entries not in the list
are never read. The first language whose cleaned text is at least `preferredLength` long wins.
Shorter texts are kept as candidates while the walk continues, and the longest candidate wins if
no language reaches the preferred length (on equal length, the earlier language). At most one
Action API request per language tried; an extract already cached costs none. Every request of the
call carries the call's one queue ticket.

It resolves `null` when no preferred language yields a biography: no title, page missing, a title
the edition calls invalid or that links to another wiki, a disambiguation page, or a cleaned text
that is empty or under `minLength`. It **rejects** when a request it needed failed. It never
answers with a later language because an earlier one failed (the result would then flip between
calls), and, with the default `staleOnError`, never with a stored copy in place of the failure. An
invalid language code or title, and `languages` that is not an array, reject with `TypeError`
before the first request.

`biography` options (`WikipediaBiographyOptions`):

- `maxChars` (default: `1200`): Characters requested from the extract API (`exchars`). A whole
  number of at least 1; a value above 1,200 is sent as given.
- `introOnly` (default: `false`): Only the lead section. Off by default: on some editions the lead
  is a one-sentence stub. `true` or `false`.
- `minLength` (default: `40`): A cleaned text shorter than this is no biography (stub, shell page).
  Counted in UTF-16 units, so a complete one-sentence lead in Chinese or Japanese can fall under it:
  lower it for those editions. A non-negative number; an empty text is none whatever the value.
- `preferredLength` (default: `120`): A cleaned text at least this long ends the language walk. A
  non-negative number.
- `minLengthAfterSentenceTrim` (default: `122`): A text that does not end on a sentence is cut back
  to the last one, unless fewer characters than this would remain. A non-negative number.
- `sentenceTerminators` (default: `. ! ? 。 ！ ？ । ۔ ؟`): Characters that end a sentence: a starting
  selection for Latin, CJK, Devanagari and Arabic-script editions, not a full list (Thai, written
  without terminators, is never trimmed). Non-empty strings.
- `closingMarks` (default: `" ' ” ’ » ) ]`): Marks that may stand behind a sentence terminator
  without making the text incomplete (`."`, `?”`, `.)`): a starting selection for Latin-script
  editions, not a full list (add `」` and `』` for Japanese, `“` for German closing quotes). Non-empty
  strings; `[]` judges the text on its very last character.
- `cleanup` (default: none): Language-specific rules (`WikipediaBiographyCleanupRules`) keyed by
  edition code; `'*'` applies to every language and is merged with the language's own entry. A key
  that is neither `'*'` nor an edition code, and a malformed rule, are a `ConfigError`.

`maxChars` and `introOnly` are part of the cache key; the other fields apply on every read. An
abbreviation dot in front of a space ("feat.", "Dr.") counts as a sentence end: nothing tells it
apart.

### The result

`WikipediaBiography`:

| Field                    | Meaning                                                                                                                                                                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`                   | Plain text: no markup, entities decoded. **Not HTML-safe**: escape it before putting it into HTML.                                                                                                                         |
| `language`               | The edition the text comes from, as its subdomain: the language of `text` and the host of `attribution.articleUrl`.                                                                                                        |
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
   sides stay apart. Control characters (other than tab and line breaks) and unpaired UTF-16
   surrogates are dropped.
3. The API's truncation marker ("…" or "...") at the end is removed.
4. `/…/` and `[…]` groups that hold phonetic characters are removed. A pair of slashes around
   ordinary words ("EX/IT … and/or") stays.
5. Empty parentheticals are removed, including a label with nothing behind its colon
   ("(German:)"), whether step 1 or 4 emptied them or the extract came that way. No language rule
   is needed for that. Spaces are closed up only where something was removed, and of two
   separators that meet there ("Example, […], is") one stays; the rest of the text keeps its
   typography.
6. A trailing parenthetical that never closes is dropped as cut off.
7. A text that does not end on a sentence terminator (closing marks behind one are allowed) is
   cut back to the last complete sentence, unless fewer than `minLengthAfterSentenceTrim`
   characters would remain.

Steps 3, 6 and 7 set `truncated`.

What no markup identifies is language-specific, so it is opt-in. Two rule sets ship, as a starting
selection (both frozen):

| Preset                           | Removes                                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WIKIPEDIA_EN_BIOGRAPHY_CLEANUP` | Respelling aids (`pronunciationWords: ['pronunciation']`) and the "(born …)" clause (`parentheticalPrefixes: ['born']`).                                                                    |
| `WIKIPEDIA_DE_BIOGRAPHY_CLEANUP` | "Aussprache" aids, the "(\* 4. April 1998 in …)" birth convention and the clauses that open with the birth or legal name (`parentheticalPrefixes: ['*', 'geboren', 'geb.', 'bürgerlich']`). |

Rules for another language are data, not regular expressions:

```ts
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import {
  createWikipediaClient,
  mergeWikipediaCleanupRules,
  WIKIPEDIA_DE_BIOGRAPHY_CLEANUP,
  WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
  type WikipediaBiographyCleanupRules,
} from 'music-api-toolkit/wikipedia';

const nlBiographyCleanup: WikipediaBiographyCleanupRules = {
  pronunciationWords: ['uitspraak'],
  parentheticalPrefixes: ['geboren'],
};

const wikimedia = createWikimediaClient({ userAgent: 'my-app/1.0.0 (https://example.org/contact)' });
const wikipedia = createWikipediaClient({
  wikimedia,
  languages: ['nl', 'de', 'en'],
  biography: {
    cleanup: {
      '*': { transform: (text) => text.replace(/\s+/g, ' ') },
      en: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
      de: mergeWikipediaCleanupRules(WIKIPEDIA_DE_BIOGRAPHY_CLEANUP, {
        parentheticalPrefixes: ['genannt'],
      }),
      nl: nlBiographyCleanup,
    },
  },
});
```

| Rule                    | Effect                                                                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pronunciationWords`    | Words that mark a pronunciation aid: an `<i>` or `<span>` whose `title` attribute contains one is removed, and so is a parenthesised label that ends in one ("(German pronunciation)"). Case-insensitive. |
| `parentheticalWords`    | A parenthetical containing one of these words anywhere is removed whole. Case-insensitive. Fit for words that occur in nothing else: "born" here would also remove "(Born to Shine, 2011)".               |
| `parentheticalPrefixes` | A parenthetical whose text, or one of whose `;`-separated parts, starts with one of these is removed whole: "(born 4 April 1998)", "(Jane Doe; born 1998)". Matched as written, letter case included.     |
| `transform`             | Runs last on the finished plain text, before the length guards (`minLength`, `preferredLength`). Receives `(text, article)`, the article under its canonical title. Must be pure.                         |

Every word and prefix is matched as a whole word and in Unicode NFC; a side of the word that is
not a letter or digit (the dot of "geb.", the `*`) needs no boundary. Each list is an array of
strings. In a client, a `transform` that throws or returns something other than a string is
skipped: the text stays as the built-in steps made it, the logger gets a warning, and the read
does not fail.

`mergeWikipediaCleanupRules(...rules)` concatenates the lists, runs the `transform`s in argument
order and skips `undefined` arguments. A list that is not an array and a field no rule object has
reject with `TypeError`.

`cleanWikipediaBiographyExtract(html, options?)` is the pipeline on its own, for callers that
fetch extracts themselves or test their rules. Its options (`WikipediaCleanExtractOptions`) are
`rules`, `article` (handed to `transform`; default an article with empty fields),
`minLengthAfterSentenceTrim`, `sentenceTerminators` and `closingMarks`, with the defaults of the
`biography` options. An unknown option field, an unknown rule field and a list that is not an
array reject with `TypeError`. It applies no `minLength`: an extract with nothing left comes back
as an empty `text`, which `getBiography` treats as no biography. It calls `rules.transform`
directly, so here a throwing `transform` throws. Its `text` is plain text and **not HTML-safe**,
like a biography's: escape it before putting it into HTML.

```ts
import {
  cleanWikipediaBiographyExtract,
  WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
  type WikipediaCleanExtractOptions,
} from 'music-api-toolkit/wikipedia';

const options: WikipediaCleanExtractOptions = {
  rules: WIKIPEDIA_EN_BIOGRAPHY_CLEANUP,
  article: { language: 'en', title: 'Example Band' },
};
const { text, truncated } = cleanWikipediaBiographyExtract(
  '<p><b>Example Band</b> (born 4 April 1998) is a band.</p>',
  options,
);
console.log(text, truncated); // "Example Band is a band." false
```

## Attribution

Wikipedia text is licensed under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Among the licence's conditions,
the ones this library returns data for are:

1. a **link to the article**;
2. a **licence notice**;
3. an indication that the text was **modified**; a shortened extract is a modification.

What the library returns for each of the three:

| Condition           | Field                                                                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Link to the article | `attribution.articleUrl`, for the article the text came from (`biography.language` and `biography.title`), which may not be the one asked for first. |
| Licence notice      | `attribution.license`: SPDX `id`, `name` and `url`.                                                                                                  |
| Modification        | `attribution.modified` (always `true`: an extract is cleaned) and `attribution.truncated` (the text is shorter than the article).                    |

What the library does not handle, and what is the re-user's to check against the licence (the
Creative Commons Attribution-ShareAlike 4.0 International legal code; the deed is linked above)
and against the Wikimedia Foundation's terms of use:

- **ShareAlike.** What the "SA" condition asks of an app that ships or stores an adapted,
  shortened extract.
- **The form of author credit.** Whether a link to the article is enough credit for its authors
  in your setting.
- **Which version of the text.** `articleUrl` points at the live article, while the extract can
  be as old as `ttl.biographyMs` (7 days by default) and, with `staleOnError`, as old as
  `ttl.maxStaleMs`. No revision id or permalink is returned.

One way to word a credit line from those fields:

```ts
import type { WikipediaBiography } from 'music-api-toolkit/wikipedia';

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** "Adapted and shortened from the Wikipedia article "Example Band", licensed CC BY-SA 4.0." */
export function creditLineHtml(biography: WikipediaBiography): string {
  const { articleUrl, license, truncated } = biography.attribution;
  const verb = truncated ? 'Adapted and shortened' : 'Adapted';
  return (
    `${verb} from the Wikipedia article ` +
    `<a href="${escapeHtml(articleUrl)}">${escapeHtml(biography.title)}</a>, licensed ` +
    `<a href="${escapeHtml(license.url)}">CC BY-SA 4.0</a>.`
  );
}

export function creditLineText(biography: WikipediaBiography): string {
  const { articleUrl, license, truncated } = biography.attribution;
  return (
    `${truncated ? 'Adapted and shortened' : 'Adapted'} from the Wikipedia article ` +
    `"${biography.title}" (${articleUrl}), licensed ${license.id} (${license.url}).`
  );
}
```

Every value goes through `escapeHtml`, and every attribute is double-quoted. If you store the
text, store the attribution fields with it. The library returns the data; it shows no notice
itself. Nothing on this page is legal advice.

Pageview data is published under [CC0](https://creativecommons.org/publicdomain/zero/1.0/)
(`WIKIMEDIA_PAGEVIEWS_LICENSE`).

## Pageviews

What the number is: requests for an article, by default from human readers on all platforms
(`agent: 'user'`, `access: 'all-access'`), since 1 July 2015 (`WIKIPEDIA_PAGEVIEWS_FIRST_DAY`). It
is not a count of people and not a follower figure. A read is made for exactly the title passed.

| Method                                 | Returns                                                                                                                                 | Notes                                                                                                                                                               |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getPageviews(article, options?)`      | `WikipediaPageviewSeries`: `article`, `window`, `access`, `agent`, `points` (`WikipediaPageviewPoint[]`: `{ date, views }`) and `total` | HTTP 404 ("no data for this title") is a series with `total: 0`; every other failure rejects. The series is deep-frozen and may be the object another caller holds. |
| `getPageviewTotal(articles, options?)` | `WikipediaPageviewTotal`: `{ total, window, editions }`, `editions` being `{ article, total }` per distinct article in input order      | The sum over exactly the articles passed, de-duplicated. If any edition fails the call rejects. An empty list is a total of `0` without a request.                  |
| `getPageviewSpike(articles, options?)` | `WikipediaPageviewSpike \| null`                                                                                                        | See [Spike measure](#spike-measure).                                                                                                                                |

The first two take `WikipediaPageviewOptions`: the defaults below plus the read options. An
article is a `WikipediaArticle`; its title is normalised as described under
[Language codes](#language-codes), and the series carries it that way. The same edition with two
different titles is two articles. `window` on a result is the `WikipediaResolvedPageviewWindow`
that was read: `{ start, end, granularity }`, both days `YYYYMMDD`, inclusive, UTC. A point's
`date` is `YYYYMMDD`; for monthly data it is the first day of the month. A view count the API
sends that is not a whole number of at least 0 counts as 0.

Which editions to sum is your choice: pass the articles you want counted. There is no partial
sum: a total that silently lacks an edition would understate the figure. Every edition of one call
shares one window, resolved once when the call starts.

`pageviews` defaults (`WikipediaPageviewDefaults`), each overridable per call:

| Option                | Default                | Meaning                                                                                                                                                                               |
| --------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `window`              | `{ kind: 'all-time' }` | See below.                                                                                                                                                                            |
| `access`              | `'all-access'`         | `WikipediaPageviewAccess`: `'all-access'`, `'desktop'`, `'mobile-web'` or `'mobile-app'`.                                                                                             |
| `agent`               | `'user'`               | `WikipediaPageviewAgent`: `'user'`, `'all-agents'`, `'spider'` or `'automated'`.                                                                                                      |
| `monthPublishLagDays` | `3`                    | Days into a month before the previous month counts as published. A non-negative number.                                                                                               |
| `dayPublishLagDays`   | `2`                    | Days before today that the newest daily figure is assumed published. A non-negative number.                                                                                           |
| `totalStore`          | `'series'`             | What `getPageviewTotal` stores per article: `'series'`, the whole series (the entry `getPageviews` reads too, about 140 points for an all-time window), or `'total'`, the one number. |

A call can also name `now` (epoch milliseconds): the instant its window is resolved from, in place
of the client's clock, for a caller that fixes "today" for a batch of reads or replays a past day.
A value that is not a finite number rejects with `RangeError`.

**Total-only callers: use `totalStore: 'total'`.** With the default `'series'`, `getPageviewTotal`
stores each article's whole series, many times the size of the one number it returns, because
that entry is shared with `getPageviews`. With `'total'` the series is fetched and only its sum is
stored, under a key of its own. The two stores never read each other's entries, so a later
`getPageviews` for the article fetches its series, and a client that needs both keeps `'series'`.

Windows (`WikipediaPageviewWindow`):

| Window                                       | Covers                                                                                                                                                               | Granularity |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `{ kind: 'all-time' }`                       | From `WIKIPEDIA_PAGEVIEWS_FIRST_DAY` to the end of the last full, published month.                                                                                   | monthly     |
| `{ kind: 'months', count }`                  | The last `count` full, published months.                                                                                                                             | monthly     |
| `{ kind: 'days', count }`                    | The last `count` published days.                                                                                                                                     | daily       |
| `{ kind: 'range', start, end, granularity }` | Explicit, inclusive, `YYYYMMDD` in UTC; a start before `WIKIPEDIA_PAGEVIEWS_FIRST_DAY` is moved to it. For monthly granularity pass first-of-month and end-of-month. | as given    |

`resolveWikipediaPageviewWindow(window, now, lags?)` computes the window a call would read,
without a request. It is pure and works in UTC; `lags` takes `monthPublishLagDays` and
`dayPublishLagDays` (an unknown field is a `TypeError`). A count below 1, a day that is not a real
calendar day, a start after the end, a window outside the years 0000 to 9999 and an invalid `now`
or lag throw `RangeError`.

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
  { language: 'en', title: 'Example Band' },
  { window: { kind: 'months', count: 12 } },
);
console.log(lastYear.total, lastYear.points.length);

// Desktop readers only, from the network; a failed refresh rejects.
const access: WikipediaPageviewAccess = 'desktop';
const agent: WikipediaPageviewAgent = 'user';
const daily = await wikipedia.getPageviews(
  { language: 'en', title: 'Example Band' },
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
  awaited before the next is sent, all under the call's one queue ticket. The Wikimedia client
  runs the pageview endpoints in its metrics lane (one request at a time by default, counted with
  the REST lane against the published REST limit; see [wikimedia](wikimedia.md)). A total over
  _n_ editions costs _n_ requests in a row.
- **The first failure ends the loop.** The remaining requests are not sent; the editions already
  answered stay cached.
- **No stored copy answers a failure by default.** With the default `staleOnError: 'never'` a
  failed read rejects, with or without `refresh`: an old series in place of the failure would
  enter a sum as if it were the figure asked for. `staleOnError` changes that for a caller that
  would rather show an older figure and be told (see [Caching](#caching)).
- **`points` may have gaps.** Only buckets the API returned are listed; a day or month without
  views may be absent.

## Spike measure

`getPageviewSpike(articles, options?)` reads a daily window for the articles and compares its last
`recentDays` with the `baselineDays` before them. The window is `recentDays + baselineDays` and
`leadInDays` in front of them (7 by default, so 67 days with the defaults). The lead-in days are
not measured; they only show that the article existed when the baseline began. `leadInDays` is a
whole number of at least 0 (`RangeError` otherwise); with 0 a single absent day at the baseline's
start gives no judgement.

Its options (`WikipediaPageviewSpikeReadOptions`) are the measure's options, the read options,
`access`, `agent`, `leadInDays` and `now`. `access` and `agent` pick the traffic counted for this
call, like on the other pageview reads, and are part of each series' cache key; without them the
client's defaults apply. The publishing lag is the client's `dayPublishLagDays`. With no article it
resolves `null` without a request.

`measureWikipediaPageviewSpike(series, options?)` is the same measure as a pure function over
daily series of one window that you already hold. It takes the `WikipediaPageviewSpikeOptions`
(an unknown field is a `TypeError`):

| Option                  | Default                                                                 | Meaning                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `recentDays`            | `7`                                                                     | Length of the recent period. A whole number of at least 1.                                                                          |
| `baselineDays`          | `53`                                                                    | Length of the baseline period before it. A whole number of at least 1. The whole period must be there to compare with.              |
| `minRatio`              | `2.5`                                                                   | Recent daily average divided by baseline daily average needed to spike. A non-negative number.                                      |
| `minRecentDailyAverage` | `50`                                                                    | A recent daily average below this never counts as a spike. A non-negative number.                                                   |
| `minDaysWithData`       | 30, or half of `recentDays + baselineDays` (rounded up) if that is less | Fewer dates with data than this in the two periods: no judgement. A non-negative number no larger than `recentDays + baselineDays`. |

An option out of its range throws `RangeError`; a series that is not daily, or whose window
differs from the first one's, throws `TypeError`.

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
  only when the baseline's first day and all the days in front of it are absent. A window of
  exactly both periods passed to `measureWikipediaPageviewSpike` leaves the baseline's first day
  as the only proof; pass a longer window to carry it in front of the baseline;
- fewer than `minDaysWithData` dates of the two periods carry data.

The defaults are a starting point, not a calibrated threshold.

## Caching

- The **raw** extract is cached per article, `maxChars` and `introOnly`; the clean-up runs on
  every call, so changed rules take effect at once.
- A missing page, an invalid title, a title that links to another wiki, a disambiguation page and
  an empty extract are cached as a stored miss (`ttl.biographyMissMs`).
- Pageview series are cached per article, resolved window, access and agent; a series with
  `total: 0` from a 404 is cached like any other. The resolved window is part of the key, so a new
  month or day starts a new entry by itself.
- With `totalStore: 'total'`, `getPageviewTotal` stores one number per article, window, access and
  agent instead of the series.
- Keys begin with `wikipedia:extract:v1:`, `wikipedia:pageviews:v1:` and
  `wikipedia:pageview-total:v1:`; what follows is internal and not part of the API. They carry
  article titles; see the privacy note in the README for what that means for a persistent cache.
- `refresh: true` goes to the network and writes the result. A failed refresh rejects (unless
  `staleOnError` is `'reads-and-refresh'`).
- `cache: false` stores nothing, and so does a `ttl` lifetime of `0`; concurrent identical reads
  still share one request.
- A failure is never cached. With the default `staleOnError: 'never'` no read of this module is
  answered from a stored copy in place of a failure, with or without `refresh`: an old text or
  figure handed out instead of the error could not be told from a current one.
- `staleOnError: 'reads'` answers a failed read without `refresh` from the stored copy, and
  `'reads-and-refresh'` a failed `refresh` too: at most `ttl.maxStaleMs` old, never from a stored
  miss (no article, an empty extract, a series or total of zero), and reported to `onStale` once
  per article answered that way, before the read resolves. `event.provider` is `'wikipedia'`;
  `event.kind` is `'biography'` (an extract), `'pageviews'` (a series, also the series behind a
  total or a spike) or `'pageview-total'` (a total stored alone). `getPageviewTotal` then sums
  older and current figures without telling them apart in its result; `onStale` is the signal. The
  setting is the package-wide one:
  [the `staleOnError` rule](core.md#staleonerror-may-a-failed-read-be-answered-from-an-older-copy).

## Errors

- `ConfigError`: Creating a client without `wikimedia`, with `languages` that is not a non-empty
  array of valid edition codes, with an invalid `biography` option (`maxChars`, `introOnly`, a
  length option, `sentenceTerminators`, `closingMarks`, a `cleanup` key or rule), pageview default
  (`window`, `access`, `agent`, a publish lag, `totalStore`), `ttl` field, `staleOnError`, `onStale`
  or `now`, with a `logger` that is not an object, with `null` for an option or a field of
  `biography`, `pageviews` or `ttl`, or with an unknown option (at the top level or inside
  `biography`, `pageviews` or `ttl`). `provider` is `'wikipedia'`.
- `TypeError`: A call with an invalid language code, title, access, agent or `totalStore`, a request
  that is no object, `languages` that is not an array, `articles` that is neither a list nor
  `{ titles }`, a `ticket` that is no ticket; a spike series that is not daily or whose window
  differs from the first one's; an unknown option field of `measureWikipediaPageviewSpike`,
  `cleanWikipediaBiographyExtract`, `mergeWikipediaCleanupRules` or
  `resolveWikipediaPageviewWindow`. Before any request.
- `RangeError`: A window with a count below 1, a malformed date or granularity, or a start after the
  end; an invalid publish lag, `now`, `leadInDays` or `maxQueueMs`; a spike option out of range.
- `ParseError`: An ok answer that is not the document the read promises: an extract answer without a
  page entry or under a title no article can have, a pageview answer without its item list
  (`provider: 'wikipedia'`), or a body that is not JSON (`provider: 'wikimedia'`). A failure,
  never a miss, and never cached.
- `WikimediaApiError`: An Action API `error` body (from `music-api-toolkit/wikimedia`).
- `RateLimitError`: HTTP 429 or 503, an Action API `ratelimited` or `maxlag` answer, or a request
  the paused Wikimedia client did not send. Carries `retryAfterMs` when the host named one or a
  pause is running; wait at least that long before you call again.
- `TimeoutError`: A request without a complete answer within the Wikimedia client's `timeoutMs`, or,
  with `queued: true`, one that waited longer than `maxQueueMs` for its turn and was not sent.
- `HttpError`, `NetworkError`, `StalledError`: From the Wikimedia client, unchanged: another HTTP
  failure, a lost connection, a lane its stall breaker has closed.

A bad option is a `ConfigError` when the client is created and a `TypeError` or `RangeError` when
it is a call argument. Every message this module throws starts with `wikipedia: `. Nothing is
retried in this module. Tell the classes apart with the guards (`isParseError`,
`isRateLimitError`, `isWikimediaApiError`, …): `instanceof` holds within one copy of the package
only.

## Known limitations

- No search by name: every read takes titles you hold.
- No revision id or permalink comes with an extract (see [Attribution](#attribution)).
- The pageview reads of one call go out one after another; a total over many editions takes as
  many requests in a row.
- With `staleOnError` other than `'never'`, a total can mix older and current figures; only
  `onStale` tells.
- An abbreviation dot ("feat.", "Dr.") counts as a sentence end in the clean-up; Thai, written
  without terminators, is never trimmed; `minLength` counts UTF-16 units.
- The clean-up cannot tell a pair of parentheses the API left empty from one that is article text:
  a work titled "( )" loses its title ("Their third album, ( ), was released" becomes "Their third
  album, was released"), and "(note:)" is removed like "(German:)".
- The spike defaults are a starting point, not a calibrated threshold.
- No per-call timeout and no cancellation: the Wikimedia client's `timeoutMs` and `maxQueueMs`
  bound a call.

## Unverified against the live API

Taken from the MediaWiki and Wikimedia documentation and not checked against a live response:

- the maximum of 1,200 for `exchars`, and what the API does with a larger value (it is sent as
  given);
- the page shape of `formatversion=2` and the `pageprops.disambiguation` key;
- the position of the truncation marker ("…") in an HTML extract;
- the class names of pronunciation elements (`IPA`, `IPA-label`);
- HTTP 404 for a title without pageview data, and `YYYYMMDD` `start`/`end` values answered with
  `YYYYMMDDHH` timestamps;
- that the pageview endpoint neither resolves redirects nor folds case, and that it leaves out
  days without views and the days before an article existed;
- that a monthly range drops partial months (hence first-of-month to end-of-month);
- that the monthly aggregate appears a day or two after a month closes and daily figures within
  two days (the two publish-lag defaults).

## Terms

As read on 2026-12-09 from the documents linked below. This is a summary, not legal advice, and
nothing here says that a particular use is permitted.

- **Licences.** Wikipedia text is under
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/): a re-user shows a link to the
  article, a licence notice, and indicates modification; a shortened extract is a modification
  (see [Attribution](#attribution) for what the library returns and what it leaves to you).
  Pageview data and Wikidata are under [CC0](https://creativecommons.org/publicdomain/zero/1.0/).
- **User-Agent.** The Wikimedia
  [User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy)
  requires a User-Agent with the client's name, version and a contact (URL or e-mail address);
  requests without one, or with a generic one, fail with HTTP 403. Never copy a browser's
  User-Agent. A browser page cannot set the header; the Wikimedia client also sends
  `Api-User-Agent`.
- **Rate limits.** The [API rate limits](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits)
  page, which calls them new in 2026 and subject to experimentation and change, gives for
  unauthenticated requests 200 requests a minute with a compliant User-Agent (10 without), one
  Action API request at a time, three REST requests at a time and fewer than 5 requests a second.
  It asks to honour a 429's `Retry-After`, else to wait at least 5 seconds or back off
  exponentially, and to wait 5 seconds after a request that took more than a second to serve. The
  [robot policy](https://wikitech.wikimedia.org/wiki/Robot_policy) covers automated clients.
  High-volume and commercial users are referred to Wikimedia Enterprise.
- **What this library does about them.** The Wikimedia client validates the format of the
  User-Agent and paces **one** client instance, with limits you can override (see
  [wikimedia](wikimedia.md)). It cannot see what other instances or processes send.

This library is unofficial: it is not affiliated with, endorsed or sponsored by the Wikimedia
Foundation. Wikipedia and Wikidata are trademarks of their respective owners. Other names are
trademarks of their respective owners. The MIT licence covers the library's code, not the data
the APIs return.

## Exports

Everything `music-api-toolkit/wikipedia` exports; the root entry `music-api-toolkit` re-exports the
same names. Results and the exported constants are typed `readonly`.

### Factory

- `createWikipediaClient`: `(config: WikipediaClientConfig) => WikipediaClient`; throws
  `ConfigError`.

### Client type

- `WikipediaClient`: the four methods `getBiography`, `getPageviews`, `getPageviewTotal`,
  `getPageviewSpike`.

### Config and option types

- `WikipediaClientConfig`: what the factory takes (`wikimedia`, `cache`, `logger`, `languages`,
  `biography`, `pageviews`, `ttl`, `staleOnError`, `onStale`, `now`).
- `WikipediaTtlConfig`: the four cache lifetimes in ms (`biographyMs`, `biographyMissMs`,
  `pageviewsMonthlyMs`, `pageviewsDailyMs`) and `maxStaleMs`, each optional.
- `WikipediaBiographyOptions`: how an extract is requested and cleaned (`maxChars`, `introOnly`, the
  length guards, `sentenceTerminators`, `closingMarks`, `cleanup`).
- `WikipediaBiographyCleanupRules`: language-specific clean-up data (`pronunciationWords`,
  `parentheticalWords`, `parentheticalPrefixes`, `transform`).
- `WikipediaCleanExtractOptions`: options of `cleanWikipediaBiographyExtract` (`rules`, `article`,
  `minLengthAfterSentenceTrim`, `sentenceTerminators`, `closingMarks`).
- `WikipediaReadOptions`: per-call `priority`, `refresh`, `ticket` and `maxQueueMs`, accepted by
  every method.
- `WikipediaArticle`: one article in one edition, `{ language, title }`.
- `WikipediaTitles`: `{ titles }`, article titles by edition subdomain, the shape of Wikidata
  sitelinks; taken by `getBiography`, `getPageviewTotal` and `getPageviewSpike`.
- `WikipediaBiographyRequest`: `{ titles, languages? }` or one `WikipediaArticle`.
- `WikipediaPageviewDefaults`: `window`, `access`, `agent`, the two publish lags and `totalStore`.
- `WikipediaPageviewOptions`: `WikipediaPageviewDefaults` plus `WikipediaReadOptions` and a per-call
  `now`, for `getPageviews` and `getPageviewTotal`.
- `WikipediaPageviewWindow`: the window to read: `all-time`, `months`, `days` or `range`.
- `WikipediaPageviewAccess`: `'all-access' | 'desktop' | 'mobile-web' | 'mobile-app'`.
- `WikipediaPageviewAgent`: `'user' | 'all-agents' | 'spider' | 'automated'`.
- `WikipediaPageviewSpikeOptions`: the measure's periods and thresholds.
- `WikipediaPageviewSpikeReadOptions`: `WikipediaPageviewSpikeOptions` plus `WikipediaReadOptions`,
  `access`, `agent`, `leadInDays` and `now`, for `getPageviewSpike`.

### Result types

- `WikipediaBiography`: `text`, `language`, `title`, `requestedTitle` and `attribution`.
- `WikipediaLicenseInfo`: `{ id, name, url }` of a licence, `id` being its SPDX identifier.
- `WikipediaPageviewSeries`: one article's series: `article`, `window`, `access`, `agent`, `points`,
  `total`.
- `WikipediaPageviewPoint`: `{ date, views }`, one day or month of a series.
- `WikipediaPageviewTotal`: `{ total, window, editions }`, the sum across articles.
- `WikipediaResolvedPageviewWindow`: `{ start, end, granularity }`, the window actually requested.
- `WikipediaPageviewSpike`: `{ recentDailyAverage, baselineDailyAverage, ratio, spiking }`.

### Helpers

- `wikipediaArticleUrl`: `(language, title) => string`, the canonical article URL for an attribution
  link; spaces become underscores, `/` and `:` stay readable, the host is the edition's subdomain
  (`nb` gives `no.wikipedia.org`); `TypeError` for an invalid code or title.
- `cleanWikipediaBiographyExtract`: `(html, options?) => { text, truncated }`, the clean-up pipeline
  on its own; the text is not HTML-safe.
- `mergeWikipediaCleanupRules`: `(...rules) => WikipediaBiographyCleanupRules`; concatenates the
  word lists, `transform`s run in argument order, `undefined` entries are skipped; `TypeError` for a
  list that is not an array or an unknown field.
- `resolveWikipediaPageviewWindow`: `(window, now, lags?) => WikipediaResolvedPageviewWindow`; pure,
  all dates UTC; `RangeError` for an invalid window, `now` or lag.
- `measureWikipediaPageviewSpike`: `(series, options?) => WikipediaPageviewSpike | null`; the spike
  measure as a pure function.

### Constants

- `WIKIPEDIA_EN_BIOGRAPHY_CLEANUP`: opt-in rules for English articles (frozen).
- `WIKIPEDIA_DE_BIOGRAPHY_CLEANUP`: opt-in rules for German articles (frozen).
- `WIKIPEDIA_PAGEVIEWS_FIRST_DAY`: `'20150701'`, the first day per-article pageview data exists.
- `WIKIPEDIA_TEXT_LICENSE`: the `WikipediaLicenseInfo` of CC BY-SA 4.0 (`id: 'CC-BY-SA-4.0'`),
  frozen.
- `WIKIMEDIA_PAGEVIEWS_LICENSE`: the `WikipediaLicenseInfo` of CC0 (`id: 'CC0-1.0'`), frozen.
