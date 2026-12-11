import type {
	Cache,
	Logger,
	QueueTicket,
	RequestPriority,
	StaleAnswerEvent,
	StaleOnError,
} from '../core/index';
import type { WikimediaClient } from '../wikimedia/index';

export interface WikidataClientConfig {
	/** The shared Wikimedia client: every request of this module goes through its gate. Pass
	 *  the SAME instance to every module that reads from Wikimedia. */
	wikimedia: WikimediaClient;
	/** Default: an in-memory cache of this client's own. `false`: nothing is stored, only
	 *  concurrent identical reads are still joined. Anything that is not a `Cache` (an object
	 *  with `wrap`, `peek` and `clear`) is a `ConfigError`. */
	cache?: Cache | false | undefined;
	/** Default: silent. A logger that throws or rejects never fails a read. */
	logger?: Logger | undefined;
	/** Lifetimes of the cached reads; every field is optional and falls back to its default.
	 *  A value outside the range its field names is a `ConfigError`. */
	ttl?: WikidataTtlConfig | undefined;
	/** Whether a cached read whose request failed may be answered from an older stored copy
	 *  (the package-wide `StaleOnError` rule). Default `'never'`: a failure always rejects,
	 *  because the callers of these reads (a guard, an assembled result) must see it.
	 *  `'reads'`: a read without `refresh` may be answered that way; `'reads-and-refresh'`: a
	 *  failed `refresh` too. Never from a copy older than `ttl.maxStaleMs`, and never from a
	 *  stored miss (no item, an empty claims or genre list, no label, no titles). Anything
	 *  else is a `ConfigError`. A read may set its own (`WikidataReadOptions.staleOnError`). */
	staleOnError?: StaleOnError | undefined;
	/** Default: none. Called every time a read is answered from an older copy because its
	 *  request failed, before that read resolves: the one signal that the answer is not the
	 *  source's present state. Never called for a read under `'never'`. What it throws or
	 *  rejects with is dropped. `event.provider` is `wikidata`; `event.kind` is the read:
	 *  `external-id` (`findEntityByExternalId`), `sitelinks`, `labels` (one event per item),
	 *  `claims`, `genres`. */
	onStale?: ((event: StaleAnswerEvent) => unknown) | undefined;
}

export interface WikidataTtlConfig {
	/** Lifetime of every cached read (external-id search, sitelinks, labels, claims, genres),
	 *  hits and definitive misses alike. Default 7 days. A miss lives as long as a hit: an item
	 *  that gains a statement is seen once the entry has expired, or at once with `refresh`.
	 *  A non-negative number; `0`: every read is fetched and nothing is stored (concurrent
	 *  identical reads are still joined). */
	readsMs?: number | undefined;
	/** How old a stored copy may be to answer a failed read, measured from when it was stored;
	 *  read only when `staleOnError` is not `'never'`. Default 30 days, the oldest copy the
	 *  in-memory cache keeps: the bound matters for a persistent cache that keeps entries for
	 *  good. A non-negative number; 0: never. */
	maxStaleMs?: number | undefined;
}

/**
 * The failure rule of every cached read of this module: a read that reaches the network and
 * fails REJECTS, unless the client was created with a `staleOnError` other than `'never'` and
 * holds a copy that may answer. A remembered miss never does, whatever the mode — an empty
 * claims list is no evidence once the source cannot be asked. With the default a caller that
 * builds on these reads (a guard, an assembled result) sees every failure and decides for
 * itself. Within its lifetime a stored answer is returned without a request.
 */
export interface WikidataReadOptions {
	/** Default `normal` (see `RequestPriority`). */
	priority?: RequestPriority | undefined;
	/** `true`: skip the stored answer and ask the network; the answer replaces the stored one.
	 *  A failure rejects, unless the read's `staleOnError` is `'reads-and-refresh'`. No effect
	 *  on `searchEntities`, which is not cached. */
	refresh?: boolean | undefined;
	/** This read's mode in place of the client's `staleOnError` (`'never'`, `'reads'`,
	 *  `'reads-and-refresh'`); anything else rejects with `TypeError`. A caller that builds a
	 *  result of its own from several reads passes `'never'`, so that no part of it is an old
	 *  copy presented as fresh. Default: the client's. No effect on `searchEntities`. */
	staleOnError?: StaleOnError | undefined;
	/** The logical call the read belongs to, passed to the Wikimedia client with every request
	 *  of the read (`WikimediaReadOptions.ticket`). A read answered from the cache sends
	 *  nothing; one that joins a read in flight shares its request and that request's place. */
	ticket?: QueueTicket | undefined;
	/** The queue bound of every request of the read (`WikimediaReadOptions.maxQueueMs`).
	 *  Default: the Wikimedia client's. */
	maxQueueMs?: number | false | undefined;
}

/** An item that carries an external-id statement, and its TOTAL sitelink count: every
 *  Wikimedia project counts (Commons, Wikiquote, …), so it ranks items against each other;
 *  it is not the number of Wikipedia articles and not a figure to display. */
export interface WikidataExternalIdMatch {
	readonly qid: string;
	/** `null` when the search answer carried no count: unknown, not zero. Read the sitelinks
	 *  (`getSitelinks`) for what the item has. */
	readonly sitelinkCount: number | null;
}

/** Wikipedia article titles of one item, keyed by edition subdomain (`en`, `pt`,
 *  `zh-min-nan`): the part before `.wikipedia.org`. Only language Wikipedias, never
 *  Wikiquote, Wikinews or Commons. */
export interface WikidataEntitySitelinks {
	/** The item that answered. Differs from the asked id when that one redirects to it. */
	readonly qid: string;
	readonly titles: Readonly<Record<string, string>>;
}

export type WikidataClaimRank = 'preferred' | 'normal';

/** A statement's main value. Deprecated statements and statements without a value
 *  ("unknown value", "no value") are never returned. */
export interface WikidataClaim {
	readonly rank: WikidataClaimRank;
	/** The raw datavalue: a string (external ids), `{ id: 'Q…' }` (items),
	 *  `{ time: '+1998-…' }` (points in time). */
	readonly value: unknown;
}

export interface WikidataEntityLabel {
	readonly qid: string;
	readonly label: string;
}

export interface WikidataEntitySearchCandidate {
	readonly qid: string;
	readonly label: string | null;
	readonly aliases: readonly string[];
	/** The text the search matched on (a label or an alias). */
	readonly matchedText: string | null;
}

/** `WikidataClient.getSitelinks` options. */
export interface WikidataSitelinksOptions extends WikidataReadOptions {
	/** The editions to keep, as edition codes (`en`, `zh-min-nan`), or `'all'`. */
	languages: readonly string[] | 'all';
}

/** `WikidataClient.getLabels` options. */
export interface WikidataLabelsOptions extends WikidataReadOptions {
	/** The label languages in order of preference; the multilingual label (`mul`) is asked
	 *  last. */
	languages: readonly string[];
}

/** `WikidataClient.getGenres` options. */
export interface WikidataGenresOptions extends WikidataLabelsOptions {
	/** At most this many genres. Default 8; a positive integer (`RangeError` otherwise). */
	limit?: number | undefined;
}

/** `WikidataClient.searchEntities` options. */
export interface WikidataEntitySearchOptions extends WikidataReadOptions {
	/** The language the text is matched in. */
	language: string;
	/** Default 7; an integer from 1 to 50 (`RangeError` otherwise). */
	limit?: number | undefined;
}

/** Every result of a cached read (all methods but `searchEntities`) is deep-frozen and may be
 *  the very object another caller holds (core's `deepFreeze` rule): copy it before changing it. */
export interface WikidataClient {
	/**
	 * The item whose statement `property` equals `value` (a `haswbstatement` search), plus its
	 * sitelink count, in one small response. `null`: a finished search without a hit (cached).
	 * Rejects when the search failed, and with `ParseError` when it was cut short (never cached). Rejects with `TypeError`
	 * unless `property` is a property id and `value` matches `/^[A-Za-z0-9._:-]+$/`: the value
	 * is interpolated into a search query.
	 */
	findEntityByExternalId(
		property: string,
		value: string,
		options?: WikidataReadOptions,
	): Promise<WikidataExternalIdMatch | null>;

	/**
	 * Wikipedia titles for any number of items, fetched in batches of 50 and cached per item,
	 * so a call only requests the ids it lacks. `languages`: the editions to keep, as edition
	 * subdomains, or `'all'`; `be-x-old` is read as `be-tarask` and `nb` as `no`, the subdomains
	 * the titles are keyed by. The result is keyed by the ids as asked. Per id: `null` = the item
	 * does not exist (cached). An id the answer does not mention rejects the call with
	 * `ParseError` (never cached).
	 */
	getSitelinks(
		qids: readonly string[],
		options: WikidataSitelinksOptions,
	): Promise<Readonly<Record<string, WikidataEntitySitelinks | null>>>;

	/**
	 * One label per item: the first of `languages` that has one, then the multilingual label
	 * (`mul`). Batches of 50, cached per item and language list. `null` = no label in those
	 * languages, or no such item.
	 */
	getLabels(
		qids: readonly string[],
		options: WikidataLabelsOptions,
	): Promise<Readonly<Record<string, string | null>>>;

	/**
	 * The statements of ONE property, preferred rank first (stable within a rank). `[]` = the
	 * item has none, or does not exist (cached). One request per property: the API cannot
	 * filter a full-claims read, which weighs hundreds of KB for a well-known item.
	 */
	getClaims(
		qid: string,
		property: string,
		options?: WikidataReadOptions,
	): Promise<readonly WikidataClaim[]>;

	/**
	 * Genres (P136) as labelled items, preferred rank first, at most `limit` (default 8); a
	 * genre without a label in `languages` or `mul` is left out. `[]` when the item has none.
	 * Two requests cold (the claims, one label batch).
	 */
	getGenres(qid: string, options: WikidataGenresOptions): Promise<readonly WikidataEntityLabel[]>;

	/**
	 * `wbsearchentities` for items by label or alias in one language, at most `limit`
	 * (default 7, at most 50). Not cached: the caller caches its verdict. Identical concurrent
	 * searches share one request and one deep-frozen answer. Rejects with `ParseError` when the
	 * answer carries no result list.
	 */
	searchEntities(
		text: string,
		options: WikidataEntitySearchOptions,
	): Promise<readonly WikidataEntitySearchCandidate[]>;
}
