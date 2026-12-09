import type { Cache, Logger } from '../core/index';
import type { WikimediaClient, WikimediaRequestPriority } from '../wikimedia/index';

export interface WikidataClientConfig {
	/** The shared Wikimedia client: every request of this module goes through its gate. Pass
	 *  the SAME instance to every module that reads from Wikimedia. */
	wikimedia: WikimediaClient;
	/** Default: an in-memory cache of this client's own. `false`: nothing is stored, only
	 *  concurrent identical reads are still joined. */
	cache?: Cache | false;
	/** Default: silent. A logger that throws or rejects never fails a read. */
	logger?: Logger;
	/** Lifetimes of the cached reads; every field is optional and falls back to its default.
	 *  A value that is not a positive number is a `ConfigError`. */
	ttl?: Partial<WikidataTtlConfig>;
}

export interface WikidataTtlConfig {
	/** Lifetime of every cached read (external-id search, sitelinks, labels, claims, genres),
	 *  hits and definitive misses alike. Default 7 days. A miss lives as long as a hit: an item
	 *  that gains a statement is seen once the entry has expired, or at once with `refresh`. */
	readsMs: number;
}

/**
 * The failure rule of every cached read of this module: a read that reaches the network and
 * fails REJECTS. It is never answered from a stored copy, whatever the copy's age — an empty
 * claims list or a remembered miss is no evidence once the source cannot be asked, and a caller
 * that builds on these reads (a guard, an assembled result) must see the failure to decide for
 * itself. Within its lifetime a stored answer is returned without a request.
 */
export interface WikidataReadOptions {
	/** Default `normal`. */
	priority?: WikimediaRequestPriority;
	/** `true`: skip the stored answer and ask the network; the answer replaces the stored one.
	 *  A failure rejects, as on every read. No effect on `searchEntities`, which is not cached. */
	refresh?: boolean;
}

/** An item that carries an external-id statement, and its TOTAL sitelink count: every
 *  Wikimedia project counts (Commons, Wikiquote, …), so it ranks items against each other;
 *  it is not the number of Wikipedia articles and not a figure to display. */
export interface WikidataExternalIdMatch {
	qid: string;
	sitelinkCount: number;
}

/** Wikipedia article titles of one item, keyed by edition subdomain (`en`, `pt`,
 *  `zh-min-nan`): the part before `.wikipedia.org`. Only language Wikipedias, never
 *  Wikiquote, Wikinews or Commons. */
export interface WikidataEntitySitelinks {
	/** The item that answered. Differs from the asked id when that one redirects to it. */
	qid: string;
	titles: Record<string, string>;
}

export type WikidataClaimRank = 'preferred' | 'normal';

/** A statement's main value. Deprecated statements and statements without a value
 *  ("unknown value", "no value") are never returned. */
export interface WikidataClaim {
	rank: WikidataClaimRank;
	/** The raw datavalue: a string (external ids), `{ id: 'Q…' }` (items),
	 *  `{ time: '+1998-…' }` (points in time). */
	value: unknown;
}

export interface WikidataEntityLabel {
	qid: string;
	label: string;
}

export interface WikidataEntitySearchCandidate {
	qid: string;
	label: string | null;
	aliases: string[];
	/** The text the search matched on (a label or an alias). */
	matchedText: string | null;
}

export interface WikidataClient {
	/**
	 * The item whose statement `property` equals `value` (a `haswbstatement` search), plus its
	 * sitelink count, in one small response. `null`: a finished search without a hit (cached).
	 * Rejects when the search failed or was cut short (never cached). Rejects with `TypeError`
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
	 * does not exist (cached). An id the answer does not mention rejects the call (never cached).
	 */
	getSitelinks(
		qids: readonly string[],
		options: WikidataReadOptions & { languages: readonly string[] | 'all' },
	): Promise<Record<string, WikidataEntitySitelinks | null>>;

	/**
	 * One label per item: the first of `languages` that has one, then the multilingual label
	 * (`mul`). Batches of 50, cached per item and language list. `null` = no label in those
	 * languages, or no such item.
	 */
	getLabels(
		qids: readonly string[],
		options: WikidataReadOptions & { languages: readonly string[] },
	): Promise<Record<string, string | null>>;

	/**
	 * The statements of ONE property, preferred rank first (stable within a rank). `[]` = the
	 * item has none, or does not exist (cached). One request per property: the API cannot
	 * filter a full-claims read, which weighs hundreds of KB for a well-known item.
	 */
	getClaims(qid: string, property: string, options?: WikidataReadOptions): Promise<WikidataClaim[]>;

	/**
	 * Genres (P136) as labelled items, preferred rank first, at most `limit` (default 8); a
	 * genre without a label in `languages` or `mul` is left out. `[]` when the item has none.
	 * Two requests cold (the claims, one label batch).
	 */
	getGenres(
		qid: string,
		options: WikidataReadOptions & { languages: readonly string[]; limit?: number },
	): Promise<WikidataEntityLabel[]>;

	/**
	 * `wbsearchentities` for items by label or alias in one language, at most `limit`
	 * (default 7, at most 50). Not cached: the caller caches its verdict. Rejects when the
	 * answer carries no result list.
	 */
	searchEntities(
		text: string,
		options: WikidataReadOptions & { language: string; limit?: number },
	): Promise<WikidataEntitySearchCandidate[]>;
}
