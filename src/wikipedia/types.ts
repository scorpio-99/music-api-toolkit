import type { Cache, Logger } from '../core/index';
import type { WikimediaClient } from '../wikimedia/index';

/** One article in one language edition. */
export interface WikipediaArticle {
	/** The edition's subdomain, e.g. "en", "de", "ja", "zh-min-nan" (NOT a Wikidata site id
	 *  such as "zh_min_nanwiki"). Validated: it becomes part of a host name. */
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
export interface WikipediaRequestOptions {
	/** Passed to the Wikimedia gate. Default "normal". */
	priority?: WikipediaRequestPriority;
	/** Go to the network instead of answering from the cache; the result is written. If the
	 *  request fails the call rejects — it is never answered from a stored copy. Default
	 *  false. */
	refresh?: boolean;
}

// --- Biography ---------------------------------------------------------------------------

export type WikipediaBiographyRequest =
	| {
			/** Titles by language code, e.g. { en: "Example Band", de: "Example Band (Band)" }. */
			titles: Readonly<Record<string, string>>;
			/** Preference order for this call. Default: the client's `languages`. Languages
			 *  without an entry in `titles` are skipped; entries not in the list are never read. */
			languages?: readonly string[];
	  }
	/** Exactly one article, no fallback. */
	| WikipediaArticle;

/** Text patterns no markup identifies. All words are matched case-insensitively as whole
 *  words; they are data, never regular expressions. */
export interface WikipediaBiographyCleanupRules {
	/** Words that mark a pronunciation aid, in an element's `title` attribute and in a
	 *  parenthesised label left behind ("(German pronunciation:)"). e.g. ["pronunciation"]. */
	pronunciationWords?: readonly string[];
	/** A parenthetical containing one of these words is removed whole ("(born 4 April 1998)").
	 *  e.g. ["born"]. */
	parentheticalWords?: readonly string[];
	/** A parenthetical STARTING with one of these strings is removed whole. e.g. ["*"] for the
	 *  German birth-date convention "(* 4. April 1998 in …)". */
	parentheticalPrefixes?: readonly string[];
	/** Runs last, on the finished plain text, before the length guards. Must be pure. */
	transform?: (text: string, article: WikipediaArticle) => string;
}

export interface WikipediaBiographyOptions {
	/** Characters requested from the extract API (`exchars`). Default 1200, the maximum per
	 *  MediaWiki documentation. A larger value is sent as given; what the API does with it is
	 *  not verified. */
	maxChars?: number;
	/** Only the lead section (`exintro`). Default false: on some editions the lead is a
	 *  one-sentence stub while the body holds the biography. */
	introOnly?: boolean;
	/** A cleaned text shorter than this is no biography (stub, shell page). Default 40. An
	 *  empty text is none whatever the value, 0 included. */
	minLength?: number;
	/** A cleaned text at least this long ends the language walk. Shorter ones are kept as
	 *  candidates and the walk continues; the longest candidate wins. Default 120. */
	preferredLength?: number;
	/** When the text does not end on a sentence terminator it is cut back to the last one,
	 *  unless that would leave fewer than this many characters. Default 122. */
	minLengthAfterSentenceTrim?: number;
	/** Characters that end a sentence. Default [".", "!", "?", "。", "！", "？", "।", "۔"]. */
	sentenceTerminators?: readonly string[];
	/** Language-specific clean-up, keyed by language code; "*" applies to every language and
	 *  is merged with the language's own entry. Default: none (the neutral pipeline only). */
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
		 *  The licence requires saying so ("adapted from"). */
		modified: true;
		/** The text is shorter than the article: the API cut it at `maxChars`, the clean-up
		 *  trimmed it back to a sentence end, or only the lead section was read (`introOnly`). */
		truncated: boolean;
	};
}

// --- Pageviews ---------------------------------------------------------------------------

export type WikipediaPageviewWindow =
	/** From `PAGEVIEWS_FIRST_DAY` to the end of the last FULL month. Monthly. The default. */
	| { kind: 'all-time' }
	/** The last `count` full months. Monthly. */
	| { kind: 'months'; count: number }
	/** The last `count` published days. Daily. */
	| { kind: 'days'; count: number }
	/** Explicit, inclusive, "YYYYMMDD" UTC. Used as given (clamped to `PAGEVIEWS_FIRST_DAY`).
	 *  For monthly granularity pass first-of-month / end-of-month: the API drops partial
	 *  months. */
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
	/** Days into a month before the previous month counts as published. Default 3. */
	monthPublishLagDays?: number;
	/** Days before today that the newest daily figure is assumed published. Default 2. */
	dayPublishLagDays?: number;
}

export interface WikipediaPageviewOptions extends WikipediaPageviewDefaults, WikipediaRequestOptions {}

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
	 *  after the period's first day (a young article), gives no judgement (null). */
	baselineDays?: number;
	/** recent daily average / baseline daily average needed for `spiking`. Default 2.5. */
	minRatio?: number;
	/** A recent daily average below this never counts as a spike. Default 50. */
	minRecentDailyAverage?: number;
	/** Fewer days with data than this in the measured periods → no judgement (null).
	 *  Default 30. */
	minDaysWithData?: number;
}

/** What `getPageviewSpike` takes: the measure's options, the request options, and which
 *  traffic is counted (defaults: the client's `pageviews.access` / `pageviews.agent`). */
export interface WikipediaPageviewSpikeReadOptions
	extends
		WikipediaPageviewSpikeOptions,
		WikipediaRequestOptions,
		Pick<WikipediaPageviewDefaults, 'access' | 'agent'> {}

export interface WikipediaPageviewSpike {
	recentDailyAverage: number;
	baselineDailyAverage: number;
	/** recent / baseline; null when the baseline average is 0. */
	ratio: number | null;
	/** ratio >= minRatio && recentDailyAverage >= minRecentDailyAverage. */
	spiking: boolean;
}

// --- Client ------------------------------------------------------------------------------

/** Cache lifetimes in ms. */
export interface WikipediaTtlConfig {
	/** Raw extract per article, hits. Default 7 days. */
	biographyMs: number;
	/** Missing page / disambiguation page / empty extract. Default: same as `biographyMs`. */
	biographyMissMs: number;
	/** Monthly pageview series. Default 7 days. */
	pageviewsMonthlyMs: number;
	/** Daily pageview series. Default 1 day. */
	pageviewsDailyMs: number;
}

export interface WikipediaClientConfig {
	/** The shared Wikimedia client. Every request of this module goes through its gate; pass
	 *  the SAME instance to the wikidata client, or the two will exceed the per-client limits. */
	wikimedia: WikimediaClient;
	/** Default: a memory cache of this client's own. `false`: nothing is stored, concurrent
	 *  identical reads still share one request. */
	cache?: Cache | false;
	/** Default: silent. */
	logger?: Logger;
	/** Default language preference for `getBiography({ titles })`. Default: ["en"]. */
	languages?: readonly string[];
	biography?: WikipediaBiographyOptions;
	pageviews?: WikipediaPageviewDefaults;
	/** Overrides of the cache lifetimes. */
	ttl?: Partial<WikipediaTtlConfig>;
	/** Clock for the pageview windows, for tests and deterministic windows. Default:
	 *  `Date.now`. */
	now?: () => number;
}

export interface WikipediaClient {
	/**
	 * The biography extract of the first preferred language that has a long enough one, else
	 * the longest shorter candidate. Resolves `null` when no preferred language yields one (no
	 * title, page missing, disambiguation page, text empty or under `minLength`). Rejects with
	 * a typed error when a request it needed failed — it never answers with a later language
	 * because an earlier one failed, which would make the result flip between calls, and never
	 * with a stored copy in place of the failure. Rejects with
	 * `TypeError` for an invalid language code or title. At most one Action API request per
	 * language tried.
	 */
	getBiography(
		request: WikipediaBiographyRequest,
		options?: WikipediaRequestOptions,
	): Promise<WikipediaBiography | null>;
	/** One article's pageviews. HTTP 404 ("no data for this title") is a series with
	 *  `total: 0`; every other failure rejects, and is never answered from a stored copy. */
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
	/** `measurePageviewSpike` over a daily window of `recentDays + baselineDays` for the
	 *  articles, read one after another. `access` / `agent` pick the traffic counted, like on
	 *  the other pageview reads; an unknown value rejects with `TypeError`. `null`: not enough data to judge (no article, too few
	 *  days with data, or data that does not reach back over the whole baseline). */
	getPageviewSpike(
		articles: readonly WikipediaArticle[],
		options?: WikipediaPageviewSpikeReadOptions,
	): Promise<WikipediaPageviewSpike | null>;
}
