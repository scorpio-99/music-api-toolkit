import type { Cache, Logger, QueueTicket, StaleAnswerEvent, StaleOnError } from '../core/internal';
import type { WikimediaClient } from '../wikimedia/index';

/** One article in one language edition. */
export interface WikipediaArticle {
	/** The edition's subdomain, e.g. "en", "de", "ja", "zh-min-nan" (NOT a Wikidata site id
	 *  such as "zh_min_nanwiki"). Validated: it becomes part of a host name. The two codes
	 *  that name an edition served under another subdomain are read as that subdomain,
	 *  `be-x-old` as `be-tarask` and `nb` as `no`, and every result carries the subdomain. */
	lang: string;
	/** The article title as the edition stores it (spaces or underscores both accepted). Take
	 *  it from a Wikidata sitelink: pageviews neither resolve redirects nor fold case, so a
	 *  guessed title yields a confidently wrong number. */
	title: string;
}

export interface WikipediaLicenseInfo {
	/** SPDX identifier. */
	id: string;
	name: string;
	url: string;
}

/** The place of a request in the Wikimedia gate's queue: `high` for a read a person is
 *  waiting on, `low` for background work that may wait behind everything else. */
export type WikipediaRequestPriority = 'high' | 'normal' | 'low';

/** Per-call options every method accepts. */
export interface WikipediaReadOptions {
	/** Passed to the Wikimedia gate. Default "normal". */
	priority?: WikipediaRequestPriority;
	/** Go to the network instead of answering from the cache; the result is written. If the
	 *  request fails the call rejects — it is not answered from a stored copy unless the
	 *  client's `staleOnError` is `'reads-and-refresh'`. Default false. */
	refresh?: boolean;
	/** The logical call this one belongs to (core's `createQueueTicket`), handed to every
	 *  request of the call: within its priority the call keeps its place in the gate's queue
	 *  for all of them. Default: a ticket of the call's own, so a call that reads several
	 *  editions one after the other never queues its later editions behind calls that started
	 *  after it; pass one to group several calls into one. Anything but a ticket rejects with
	 *  `TypeError`. */
	ticket?: QueueTicket;
	/** The longest each request of the call may wait for its turn before it is sent
	 *  (`WikimediaReadOptions.maxQueueMs`): one that waits longer rejects with `TimeoutError`
	 *  (`queued: true`) without being sent, and so does the call. Default: the Wikimedia
	 *  client's `maxQueueMs`. A positive number, or `false` for no bound (`RangeError`
	 *  otherwise). */
	maxQueueMs?: number | false;
}

// --- Biography ---------------------------------------------------------------------------

export type WikipediaBiographyRequest =
	| {
			/** Titles by language code, e.g. { en: "Example Band", de: "Example Band (Band)" }.
			 *  Keys are edition subdomains, the keys Wikidata sitelinks are returned under; a
			 *  key `nb` or `be-x-old` is read as its subdomain (`no`, `be-tarask`), and the
			 *  subdomain's own entry wins when both are present. */
			titles: Readonly<Record<string, string>>;
			/** Preference order for this call. Default: the client's `languages`. Languages
			 *  without an entry in `titles` are skipped; entries not in the list are never read.
			 *  `nb` and `be-x-old` name the editions `no` and `be-tarask`. */
			languages?: readonly string[];
	  }
	/** Exactly one article, no fallback. */
	| WikipediaArticle;

/** Text patterns no markup identifies. Every entry is matched as a whole word (a side that is
 *  not a letter or digit, like the dot of "geb.", needs no boundary) and in Unicode NFC; the
 *  entries are data, never regular expressions. Each list is an array (`TypeError` /
 *  `ConfigError` otherwise). */
export interface WikipediaBiographyCleanupRules {
	/** Words that mark a pronunciation aid, in an element's `title` attribute and in a
	 *  parenthesised label left behind ("(German pronunciation:)"). Case-insensitive. e.g.
	 *  ["pronunciation"]. */
	pronunciationWords?: readonly string[];
	/** A parenthetical containing one of these words ANYWHERE is removed whole.
	 *  Case-insensitive. Fit for words that occur in nothing else: "born" here would also
	 *  remove "(Born to Shine, 2011)"; a clause that opens with a word belongs in
	 *  `parentheticalPrefixes`. */
	parentheticalWords?: readonly string[];
	/** A parenthetical whose text, or one of whose `;`-separated parts, STARTS with one of these
	 *  is removed whole: "(born 4 April 1998)", "(Jane Doe; born 1998)", and ["*"] for the
	 *  German birth-date convention "(* 4. April 1998 in …)". Matched as written, case
	 *  included: such a clause follows the edition's style in a fixed case, and a capitalised
	 *  word at the start of a parenthetical is usually a title ("(Born to Shine, 2011)"). */
	parentheticalPrefixes?: readonly string[];
	/** Runs last, on the finished plain text, before the length guards. Must be pure. */
	transform?: (text: string, article: WikipediaArticle) => string;
}

export interface WikipediaBiographyOptions {
	/** Characters requested from the extract API (`exchars`). Default 1200, the maximum per
	 *  MediaWiki documentation. A larger value is sent as given; what the API does with it is
	 *  not verified. A whole number of at least 1. */
	maxChars?: number;
	/** Only the lead section (`exintro`). Default false: on some editions the lead is a
	 *  one-sentence stub while the body holds the biography. */
	introOnly?: boolean;
	/** A cleaned text shorter than this is no biography (stub, shell page). Default 40, below
	 *  the length of one informative sentence in a Latin-script edition; counted in UTF-16
	 *  units, so a complete one-sentence lead in Chinese or Japanese can fall under it: lower
	 *  it for those editions. A non-negative number; an empty text is none whatever the value,
	 *  0 included. */
	minLength?: number;
	/** A cleaned text at least this long ends the language walk. Shorter ones are kept as
	 *  candidates and the walk continues; the longest candidate wins. Default 120, about
	 *  two sentences of a Latin-script edition (several in Chinese or Japanese). A
	 *  non-negative number. */
	preferredLength?: number;
	/** When the text does not end on a sentence terminator it is cut back to the last one,
	 *  unless that would leave fewer than this many characters. Default 122, so a text
	 *  never falls below `preferredLength` by the cut. A non-negative number. */
	minLengthAfterSentenceTrim?: number;
	/** Characters that end a sentence. Default [".", "!", "?", "。", "！", "？", "।", "۔", "؟"]:
	 *  a starting selection for Latin, CJK, Devanagari and Arabic-script editions, not a full
	 *  list (Thai, written without terminators, is never trimmed). An array of non-empty
	 *  strings. An abbreviation dot ("feat.", "Dr.") in front of a space counts as a sentence
	 *  end: nothing tells it apart. */
	sentenceTerminators?: readonly string[];
	/** Marks that may stand BEHIND a sentence terminator without making the text incomplete:
	 *  the end of a quotation or a parenthetical (`."`, `?”`, `.)`). A text that ends on a
	 *  terminator followed only by these is left whole. Default ['"', "'", "”", "’", "»", ")",
	 *  "]"]: a starting selection for Latin-script editions, not a full list (add "」" and "』"
	 *  for Japanese, "“" for German closing quotes). Non-empty strings; `[]`: no mark is looked
	 *  past, the text is judged on its very last character. */
	closingMarks?: readonly string[];
	/** Language-specific clean-up, keyed by language code (edition subdomain; `nb` and
	 *  `be-x-old` are read as `no` and `be-tarask`); "*" applies to every language and is
	 *  merged with the language's own entry. Default: none (the neutral pipeline only). A
	 *  `transform` that throws leaves the text as the built-in steps made it and is reported to
	 *  the logger; it never fails a read. */
	cleanup?: Readonly<Record<string, WikipediaBiographyCleanupRules>>;
}

export interface WikipediaBiography {
	/** PLAIN text (entities decoded, no markup). Not HTML-safe: escape it before putting it
	 *  into HTML. */
	text: string;
	lang: string;
	/** The article's canonical title after redirects — may differ from the requested one. */
	title: string;
	/** The title the caller passed. */
	requestedTitle: string;
	/** What a CC BY-SA attribution line needs. */
	attribution: {
		source: 'Wikipedia';
		/** Link target for the attribution, built from the canonical title. */
		articleUrl: string;
		/** `WIKIPEDIA_TEXT_LICENSE`. */
		license: WikipediaLicenseInfo;
		/** Always true: an extract has its markup, headings and pronunciation aids removed.
		 *  A re-user of CC BY-SA text indicates modification. */
		modified: true;
		/** The text is shorter than the article: the API cut it at `maxChars`, the clean-up
		 *  trimmed it back to a sentence end, or only the lead section was read (`introOnly`). */
		truncated: boolean;
	};
}

// --- Pageviews ---------------------------------------------------------------------------

export type WikipediaPageviewWindow =
	/** From `WIKIPEDIA_PAGEVIEWS_FIRST_DAY` to the end of the last FULL month. Monthly. The default. */
	| { kind: 'all-time' }
	/** The last `count` full months. Monthly. */
	| { kind: 'months'; count: number }
	/** The last `count` published days. Daily. */
	| { kind: 'days'; count: number }
	/** Explicit, inclusive, "YYYYMMDD" UTC. Used as given (clamped to
	 *  `WIKIPEDIA_PAGEVIEWS_FIRST_DAY`).
	 *  For monthly granularity pass first-of-month / end-of-month: per the Analytics API
	 *  documentation (unverified against the live API) the API drops partial months. */
	| { kind: 'range'; start: string; end: string; granularity: 'daily' | 'monthly' };

export type WikipediaPageviewAccess = 'all-access' | 'desktop' | 'mobile-web' | 'mobile-app';
export type WikipediaPageviewAgent = 'user' | 'all-agents' | 'spider' | 'automated';

export interface WikipediaPageviewDefaults {
	/** Default { kind: "all-time" }. */
	window?: WikipediaPageviewWindow;
	/** Default "all-access". */
	access?: WikipediaPageviewAccess;
	/** Default "user" (human readers; excludes spiders and detected automation). */
	agent?: WikipediaPageviewAgent;
	/** Days into a month before the previous month counts as published. Default 3: the
	 *  monthly aggregate appears a day or two after the month closes, and a series read before
	 *  that is one month short. A non-negative number. */
	monthPublishLagDays?: number;
	/** Days before today that the newest daily figure is assumed published. Default 2, for
	 *  the same reason. A non-negative number. */
	dayPublishLagDays?: number;
	/** What `getPageviewTotal` stores per article (the other methods always store the series).
	 *  Default `'series'`: the whole series, the entry `getPageviews` reads and writes too
	 *  (about 140 points for an all-time window). `'total'`: the one number, under a key of
	 *  its own, for a small persistent cache that holds totals for many articles; a later
	 *  `getPageviews` for the article then fetches its series. The two never read each other's
	 *  entries. Anything else is a `ConfigError` (config) or a `TypeError` (call). */
	totalStore?: 'series' | 'total';
}

export interface WikipediaPageviewOptions extends WikipediaPageviewDefaults, WikipediaReadOptions {
	/** The instant this call's window is resolved from, epoch ms, in place of the client's
	 *  `now()`: for a caller that fixes "today" for a batch of reads or replays a past day.
	 *  Default: the client's clock. A finite number (`RangeError` otherwise). */
	now?: number;
}

export interface WikipediaResolvedPageviewWindow {
	/** "YYYYMMDD", inclusive, UTC. */
	start: string;
	end: string;
	granularity: 'daily' | 'monthly';
}

export interface WikipediaPageviewPoint {
	/** "YYYYMMDD" (UTC). For monthly data the first day of the month. */
	date: string;
	views: number;
}

export interface WikipediaPageviewSeries {
	/** The article read: `title` trimmed and in its space form. */
	article: WikipediaArticle;
	window: WikipediaResolvedPageviewWindow;
	access: WikipediaPageviewAccess;
	agent: WikipediaPageviewAgent;
	/** Only buckets the API returned; a day or month without views may be absent. */
	points: WikipediaPageviewPoint[];
	/** Sum of `points`. 0 when the API has no data for this title (HTTP 404). */
	total: number;
}

export interface WikipediaPageviewTotal {
	/** Sum over all articles. 0 for an empty list or when no edition has data. */
	total: number;
	window: WikipediaResolvedPageviewWindow;
	/** One entry per distinct article, in input order. */
	editions: { article: WikipediaArticle; total: number }[];
}

export interface WikipediaPageviewSpikeOptions {
	/** Length of the recent period, in days. Default 7. */
	recentDays?: number;
	/** Length of the baseline period before it, in days. Default 53. The whole period must be
	 *  there to be compared with: a window that holds fewer days, or data that only starts
	 *  after the period's first day (a young article), gives no judgement (null). A day
	 *  without views inside the article's life is a zero, not missing history: only the run of
	 *  absent days at the START of the window counts as "before the article existed". */
	baselineDays?: number;
	/** recent daily average / baseline daily average needed for `spiking`. Default 2.5. */
	minRatio?: number;
	/** A recent daily average below this never counts as a spike. Default 50. */
	minRecentDailyAverage?: number;
	/** Fewer days with data than this in the measured periods → no judgement (null).
	 *  Default 30, or half of `recentDays + baselineDays` (rounded up) when the periods are
	 *  shorter than 60 days. A non-negative number no larger than `recentDays + baselineDays`
	 *  (`RangeError` otherwise): a larger one could never be met. */
	minDaysWithData?: number;
}

/** What `getPageviewSpike` takes: the measure's options, the request options, and which
 *  traffic is counted (defaults: the client's `pageviews.access` / `pageviews.agent`). */
export interface WikipediaPageviewSpikeReadOptions
	extends
		WikipediaPageviewSpikeOptions,
		WikipediaReadOptions,
		Pick<WikipediaPageviewDefaults, 'access' | 'agent'>,
		Pick<WikipediaPageviewOptions, 'now'> {
	/** Days read IN FRONT of the baseline. They are never summed: they carry the proof that
	 *  the article existed when the baseline began, so a day without views at the baseline's
	 *  start reads as a zero and not as "too young". Default 7. A whole number >= 0
	 *  (`RangeError` otherwise); the window read is `recentDays + baselineDays + leadInDays`
	 *  days, and with 0 a single absent day at the baseline's start gives no judgement. */
	leadInDays?: number;
}

export interface WikipediaPageviewSpike {
	recentDailyAverage: number;
	baselineDailyAverage: number;
	/** recent / baseline; null when the baseline average is 0. */
	ratio: number | null;
	/** ratio >= minRatio && recentDailyAverage >= minRecentDailyAverage. */
	spiking: boolean;
}

// --- Client ------------------------------------------------------------------------------

/** Cache lifetimes in ms. Every field but `maxStaleMs` must be a positive number
 *  (`ConfigError` otherwise). */
export interface WikipediaTtlConfig {
	/** Raw extract per article, hits. Default 7 days: article leads change slowly, and the
	 *  clean-up runs on every read, so new rules need no new fetch. */
	biographyMs: number;
	/** Missing page / disambiguation page / empty extract. Default: same as `biographyMs`;
	 *  lower it to see a newly written article sooner. */
	biographyMissMs: number;
	/** Monthly pageview series. Default 7 days: a closed month does not change, and the key
	 *  carries the window, so a new month is a new entry. */
	pageviewsMonthlyMs: number;
	/** Daily pageview series. Default 1 day: daily figures are revised for a short time after
	 *  they appear. */
	pageviewsDailyMs: number;
	/** How old a stored copy may be to answer a failed read, measured from when it was stored;
	 *  read only when `staleOnError` is not `'never'`. Default 30 days, the oldest copy the
	 *  in-memory cache keeps: the bound matters for a persistent cache that keeps entries for
	 *  good. A non-negative number; 0: never. */
	maxStaleMs: number;
}

export interface WikipediaClientConfig {
	/** The shared Wikimedia client. Every request of this module goes through its gate; pass
	 *  the SAME instance to the wikidata client, or the two will exceed the per-client limits. */
	wikimedia: WikimediaClient;
	/** Default: a memory cache of this client's own. `false`: nothing is stored, concurrent
	 *  identical reads still share one request. */
	cache?: Cache | false;
	/** Default: silent. A logger that throws or rejects never fails a read. */
	logger?: Logger;
	/** Language preference for `getBiography({ titles })`, as edition subdomains, in order.
	 *  Default: ["en"]. A non-empty array of edition codes (`ConfigError` otherwise); `nb` and
	 *  `be-x-old` are read as `no` and `be-tarask`, and a repeated edition counts once. */
	languages?: readonly string[];
	/** How an extract is requested and cleaned; every field is optional and has its default
	 *  on `WikipediaBiographyOptions`. Default: 1200 characters of the whole article, the
	 *  neutral clean-up only. Fixed per client: `maxChars` and `introOnly` are part of the
	 *  cache key, the other fields apply on every read. */
	biography?: WikipediaBiographyOptions;
	/** The window and the traffic a pageview read counts unless the call says otherwise; every
	 *  field is optional and has its default on `WikipediaPageviewDefaults`. Default: all-time
	 *  monthly views by human readers on every platform. A malformed window or an unknown
	 *  `access` / `agent` is a `ConfigError` here instead of failing every later call. */
	pageviews?: WikipediaPageviewDefaults;
	/** Overrides of the cache lifetimes; every field is optional and falls back to its
	 *  default. */
	ttl?: Partial<WikipediaTtlConfig>;
	/** Whether a read whose request failed may be answered from an older stored copy (the
	 *  package-wide `StaleOnError` rule). Default `'never'`: a failure always rejects — an old
	 *  series would enter a sum as if it were the figure asked for, and an old text could not
	 *  be told from a current one. `'reads'`: a read without `refresh` may be answered that
	 *  way; `'reads-and-refresh'`: a failed `refresh` too. Never from a copy older than
	 *  `ttl.maxStaleMs`, and never from a stored miss (no article, an empty extract, a series
	 *  or total of zero). Use it with `onStale`. Anything else is a `ConfigError`. */
	staleOnError?: StaleOnError;
	/** Default: none. Called every time a read is answered from an older copy because its
	 *  request failed, before that read resolves: the one signal that the answer is not the
	 *  source's present state. `getPageviewTotal` and `getBiography` call it once per article
	 *  answered that way. Never called under `staleOnError: 'never'`. What it throws or
	 *  rejects with is dropped. */
	onStale?: (event: StaleAnswerEvent) => unknown;
	/** Clock for the pageview windows, for tests and deterministic windows. Default:
	 *  `Date.now`. Must return epoch milliseconds; it is read once per call. */
	now?: () => number;
}

export interface WikipediaClient {
	/**
	 * The biography extract of the first preferred language that has a long enough one, else
	 * the longest shorter candidate. Resolves `null` when no preferred language yields one (no
	 * title, page missing, disambiguation page, text empty or under `minLength`). Rejects with
	 * a typed error when a request it needed failed — it never answers with a later language
	 * because an earlier one failed, which would make the result flip between calls, and (with
	 * the default `staleOnError`) never with a stored copy in place of the failure. Rejects with
	 * `TypeError` for an invalid language code or title. At most one Action API request per
	 * language tried.
	 */
	getBiography(
		request: WikipediaBiographyRequest,
		options?: WikipediaReadOptions,
	): Promise<WikipediaBiography | null>;
	/** One article's pageviews. HTTP 404 ("no data for this title") is a series with
	 *  `total: 0`; every other failure rejects (with the default `staleOnError` it is never
	 *  answered from a stored copy). The series is deep-frozen and may be the very object
	 *  another caller holds (core's `deepFreeze` rule): copy it before changing it. */
	getPageviews(
		article: WikipediaArticle,
		options?: WikipediaPageviewOptions,
	): Promise<WikipediaPageviewSeries>;
	/** The sum over exactly the articles passed (deduplicated), read one after another. If any
	 *  edition fails the call rejects — a partial sum would understate the figure — and the
	 *  remaining requests are not sent. */
	getPageviewTotal(
		articles: readonly WikipediaArticle[],
		options?: WikipediaPageviewOptions,
	): Promise<WikipediaPageviewTotal>;
	/** `measureWikipediaPageviewSpike` over a daily window for the articles, read one after
	 *  another: `recentDays + baselineDays` and `leadInDays` (default 7) in front of them, which
	 *  are not measured and only show that the article existed when the baseline began. `access` / `agent` pick
	 *  the traffic counted, like on the other pageview reads; an unknown value rejects with
	 *  `TypeError`. `null`: not enough data to judge (no article, too few days with data, or
	 *  data that does not reach back over the whole baseline: neither the baseline's first day
	 *  nor any of the lead-in days in front of it has views). */
	getPageviewSpike(
		articles: readonly WikipediaArticle[],
		options?: WikipediaPageviewSpikeReadOptions,
	): Promise<WikipediaPageviewSpike | null>;
}
