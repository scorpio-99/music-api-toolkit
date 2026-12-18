import type {
	Cache,
	Logger,
	QueueTicket,
	RequestPriority,
	StaleAnswerEvent,
	StaleOnError,
} from '../core/internal';
import type { MusicBrainzClient } from '../musicbrainz/index';
import type { WikidataClient, WikidataExternalIdMatch } from '../wikidata/index';

/** What `createIdentityBridge` takes. */
export interface IdentityBridgeConfig {
	/** The Wikidata readers. Every Wikimedia request of the bridge goes through this client and
	 *  so through the one gate behind it; the bridge creates no client of its own. */
	wikidata: WikidataClient;
	/** Without it every `musicBrainzMode` other than `'off'` rejects with `TypeError`. A value
	 *  without `findArtistIdsByUrls` and `getArtistUrlRelations` is a `ConfigError`. */
	musicBrainz?: MusicBrainzClient | undefined;
	/** Default: an in-memory cache of this bridge's own. `false`: nothing is stored, only
	 *  concurrent identical resolves are still joined. */
	cache?: Cache | false | undefined;
	/** Default: silent. A logger that throws or rejects never fails a lookup. */
	logger?: Logger | undefined;
	/**
	 * Wikipedia editions (subdomains: `en`, `pt`, `zh-min-nan`) whose article titles a result
	 * carries, in preference order; also the label language order (origin country) and, first
	 * entry, the language of the name search. Default `['en']`. A non-empty array of edition
	 * codes (`ConfigError` otherwise); a repeated edition counts once.
	 *
	 * Results are keyed by the edition's real subdomain, so `titles[key]` always builds a valid
	 * URL: `be-x-old` is read as `be-tarask` and `nb` as `no`, by the one edition table the
	 * wikidata and wikipedia clients read too, so the same list configures all three. Labels and the name search are
	 * asked in the edition's language code where the two differ (`zh-classical` → `lzh`,
	 * `zh-min-nan` → `nan`, `zh-yue` → `yue`, `bat-smg` → `sgs`, `fiu-vro` → `vro`,
	 * `roa-rup` → `rup`, `no` → `nb`, `simple` → `en`); all but the last two pairs are
	 * unverified against the live API.
	 */
	languages?: readonly string[] | undefined;
	/**
	 * Country item (the P495 / P27 value) → the Wikipedia edition of that country. When the
	 * artist's country is listed and the artist has an article there, `titles` carries it too
	 * and `homeLanguage` names it. Default `IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY`, a starting
	 * selection of countries, not a complete list; pass your own table (spread the default to
	 * extend it) or `false` for none. Keys are item ids, values edition codes (`ConfigError`
	 * otherwise). Every edition named here is asked for in the sitelinks read, and an article
	 * in one of them outside `languages` costs the origin read on the titles-only path.
	 */
	homeWikiByCountry?: Readonly<Record<string, string>> | false | undefined;
	/** Apple Music storefronts whose artist-URL form is asked of MusicBrainz, which stores the
	 *  URL in the form of the storefront it was entered under. Default
	 *  `IDENTITY_DEFAULT_APPLE_STOREFRONTS`, a starting selection, not every storefront; pass
	 *  your own list (spread the default to extend it). A non-empty array of two-letter
	 *  lower-case codes (`ConfigError` otherwise); each adds one URL to the one batched lookup,
	 *  and the list is part of the MusicBrainz cache keys. */
	appleStorefronts?: readonly string[] | undefined;
	/** Lifetimes of the bridge's own entries; every field is optional and falls back to its
	 *  default. */
	ttl?: IdentityTtlConfig | undefined;
	/** Whether `resolveArtistLinks` and `resolveEntityLinks` answer a failed (or partial)
	 *  lookup from the last complete result stored for the artist, flagged `stale`. Default
	 *  `'reads'`: a lookup without `refresh` does, a failed `refresh` is `failed` (or
	 *  `partial`). `'reads-and-refresh'`: a failed `refresh` is answered that way too.
	 *  `'never'`: no lookup is. The package-wide rule (`StaleOnError`): never from a copy older
	 *  than `ttl.maxStaleMs`, never from a stored "none". It governs the bridge's own results;
	 *  the Wikidata client below has a `staleOnError` of its own, which the bridge sets to
	 *  `'never'` for every read it builds a result from. Anything else is a `ConfigError`. */
	staleOnError?: StaleOnError | undefined;
	/** Default: none. Called every time a lookup is answered from a stored complete result
	 *  because it failed or came back partial (`stale: true`), before that lookup resolves: the
	 *  one signal besides the flag that the answer is not the source's present state. Never
	 *  called under `staleOnError: 'never'`. What it throws or rejects with is dropped.
	 *  `event.provider` is `identity`; `event.kind` is `links` (`resolveArtistLinks` and
	 *  `resolveEntityLinks` alike); `event.ageMs` equals the result's `staleAgeMs`. */
	onStale?: ((event: StaleAnswerEvent) => unknown) | undefined;
}

/** Lifetimes of the bridge's own entries in ms; every field is optional and falls back to its
 *  default. Each is a non-negative number (`ConfigError` otherwise; `null` too). */
export interface IdentityTtlConfig {
	/**
	 * Identifier results, hits and definitive misses alike, and the MusicBrainz lookups behind
	 * them. Default 7 days. One lifetime for both, so a real miss is not pinned longer than a
	 * hit. `0`: every lookup is computed and nothing is stored (concurrent identical resolves
	 * are still joined), so no stored copy can answer a failure either.
	 *
	 * It governs the bridge's entries only. The Apple id search underneath is cached by the
	 * Wikidata client for ITS `ttl.readsMs` (default 7 days), a "no item" answer included: to
	 * let a newly bridged artist be found sooner, lower both, or call with `refresh`.
	 */
	linksMs?: number | undefined;
	/** Name-match verdicts (a match, or "no acceptable entity"), each stored for the name it
	 *  was reached with. Default 24 hours: a guess the identifier routes must get the chance
	 *  to replace. `0`: a verdict is never stored, so a name match never answers in place of
	 *  MusicBrainz. */
	nameMatchMs?: number | undefined;
	/**
	 * How old a stored complete result may be to answer a failed lookup as `stale`, measured
	 * from when it was stored. Default 30 days: an artist's item, MBID and article titles change
	 * rarely, so a month-old copy is still a far better answer than none, and 30 days is also
	 * what the in-memory cache keeps (`maxStaleMs`), so the default changes nothing there and
	 * bounds a persistent cache that keeps entries for good. Beyond it the lookup is `failed`
	 * (or `partial`). 0: a failure is never answered from a stored copy.
	 */
	maxStaleMs?: number | undefined;
}

/** How the item was reached. `name` is the opt-in guess; everything else is an identifier. */
export type IdentityMatchedBy = 'apple-id' | 'musicbrainz' | 'known-qid' | 'name';

/** What the bridge knows of one artist. */
export interface IdentityArtistLinks {
	/** The Wikidata item (entity) id of the artist, `Q` and digits; `null` when no item was
	 *  reached. Persist it as `knownQid` unless `matchedBy` is `name`. */
	readonly qid: string | null;
	/** MusicBrainz artist id: the item's P434 first, the MusicBrainz lookup second. ALWAYS
	 *  `null` when `matchedBy` is `name`. A `none` result may carry one too: MusicBrainz knows
	 *  the artist of this Apple id, Wikidata has no item for it. */
	readonly mbid: string | null;
	/** Year of P571 (a group's inception), else of P2031 (a person's work period start); a date
	 *  known only to the decade or century is passed over for the next usable one. */
	readonly activeSince: number | null;
	/** P495 (country of origin), else P27 (citizenship): the item and its label in `languages`. */
	readonly origin: { readonly qid: string; readonly label: string | null } | null;
	/** Wikipedia article titles by edition: the configured `languages` that exist, plus the
	 *  home edition when there is one. The shape `WikipediaClient.getBiography`,
	 *  `getPageviewTotal` and `getPageviewSpike` take as `{ titles }`. */
	readonly titles: Readonly<Record<string, string>>;
	/** The key in `titles` that is the artist's home-country edition, when the country is in
	 *  the table and that article exists (it may also be one of `languages`). */
	readonly homeLanguage: string | null;
	/** `null` exactly when `qid` is `null`. `name`: do not persist these ids and do not seed
	 *  another identity lookup with them. */
	readonly matchedBy: IdentityMatchedBy | null;
}

/** The answer of `resolveArtistLinks` and `resolveEntityLinks`. */
export interface IdentityArtistLinksResult {
	/** `found` (an item) and `none` (definitively no item) are answers. `failed`: no route
	 *  answered; the nulls in `links` are no statement about the artist and nothing was cached. */
	readonly status: 'found' | 'none' | 'failed';
	/** Deep-frozen, and possibly the very object another caller holds (core's `deepFreeze`
	 *  rule): copy it before changing it. */
	readonly links: IdentityArtistLinks;
	/** The titles are in, an optional read (MBID, active-since, origin) failed: only those
	 *  nulls are no statement. Never cached; the next call repeats the failed reads only. */
	readonly partial: boolean;
	/** The item a stored id has to be replaced with: `knownQid` no longer leads to an article
	 *  and an IDENTIFIER route found this item, or the asked item redirects to it. */
	readonly correctedQid?: string;
	/**
	 * `true`: the lookup failed, or an optional read did, and a COMPLETE result stored for the
	 * same artist — possibly past its lifetime, never older than `ttl.maxStaleMs` — answers in
	 * its place. After a failed lookup `links` is that copy. After a failed optional read
	 * (`partial: true` as well) `links` keeps the item and titles just read, and every one of
	 * the MBID, active-since and origin that is `null` comes from the copy, also one whose own
	 * read answered "no statement". `error` carries the failure and `staleAgeMs` the copy's age; `onStale` is called. Only a stored result
	 * with an item ever answers this way, never a stored "none"; with `refresh` only under
	 * `staleOnError: 'reads-and-refresh'`, and never under `staleOnError: 'never'`. Absent
	 * otherwise.
	 */
	readonly stale?: boolean;
	/** With `stale: true` only: the time since the copy in `links` was stored, in ms. */
	readonly staleAgeMs?: number;
	/** The failure behind `failed`, `partial` or `stale`, for logging. */
	readonly error?: unknown;
}

/** When a resolve asks MusicBrainz (`IdentityResolveOptions.musicBrainzMode`). */
export type IdentityMusicBrainzMode =
	/** Wikidata only. The only mode fit for lists and grids. */
	| 'off'
	/** Ask MusicBrainz only when no item carries the Apple id. */
	| 'when-unbridged'
	/** As above, and also for the MBID of an item that has no P434. */
	| 'when-unbridged-or-no-mbid';

/** Per-call options every method accepts. */
export interface IdentityReadOptions {
	/** Default `normal` (see `RequestPriority`). */
	priority?: RequestPriority | undefined;
	/**
	 * `true`: go to the network. Stored answers are skipped — the bridge's own entries and the
	 * Wikidata and MusicBrainz reads below them — and replaced by what comes back. A failure
	 * SURFACES: `resolveArtistLinks` / `resolveEntityLinks` answer `failed` (or `partial`) and
	 * not `stale`, unless the bridge was created with `staleOnError: 'reads-and-refresh'`;
	 * `getArticleTitles` / `findEntityByAppleId` reject. Without it, a stored
	 * answer within its lifetime is returned without a request.
	 */
	refresh?: boolean | undefined;
	/** The logical call this one belongs to (core's `createQueueTicket`), handed to every
	 *  Wikidata and MusicBrainz request the call makes: within its priority the call keeps its
	 *  place in each queue for all of its requests. Default: a ticket of the call's own, so a
	 *  call's follow-up requests never queue behind calls that started after it; pass one to
	 *  group several calls into one. Anything but a ticket rejects with `TypeError`. */
	ticket?: QueueTicket | undefined;
	/** The longest each request of the call may wait for its turn before it is sent
	 *  (`WikimediaReadOptions.maxQueueMs`, `MusicBrainzReadOptions.maxQueueMs`): one that waits
	 *  longer rejects with `TimeoutError` (`queued: true`) without being sent, and the call
	 *  answers that failure like any other. Default: each client's own `maxQueueMs`. A
	 *  positive number, or `false` for no bound (`RangeError` otherwise). */
	maxQueueMs?: number | false | undefined;
}

/** What `resolveArtistLinks` takes. */
export interface IdentityResolveOptions extends IdentityReadOptions {
	/** When MusicBrainz is asked. Default `'off'`. */
	musicBrainzMode?: IdentityMusicBrainzMode | undefined;
	/** An item id stored earlier for this artist: used without any search while it still yields
	 *  an article in the configured editions; otherwise the identifier routes run. Under
	 *  `'when-unbridged-or-no-mbid'` an item without a P434 still gets the one cached
	 *  MusicBrainz lookup for its MBID (its failure: `partial`). A value that is not an item id
	 *  is ignored. */
	knownQid?: string | null | undefined;
	/** The opt-in guess by name. Default `false`. Needs `artistName`; without a usable name the
	 *  route stays closed, and so it does while the item of `knownQid` exists. Use it only where
	 *  a wrong article is tolerable and visible to a person, and persist nothing from it. */
	allowNameMatch?: boolean | undefined;
	/**
	 * The artist name exactly as Apple Music spells it. A verdict is stored per name (compared
	 * without case, diacritics and outer whitespace), so a corrected or localised name gets its
	 * own answer. A function is called at most once per call, and only when the name is needed:
	 * when the name route opens, or to look for a stored match before MusicBrainz is asked —
	 * under `'when-unbridged'` once the Apple id search of this call answered "no item", under
	 * `'when-unbridged-or-no-mbid'` before that search, so also for an artist it then names.
	 */
	artistName?: string | (() => Promise<string | null | undefined>) | undefined;
}

/** The article titles of one item (`getArticleTitles`, `getEntityArticleTitles`). */
export interface IdentityArticleTitles {
	/** The item that answered: the target when the asked id redirects (merged items), so a
	 *  stored `knownQid` that differs from it is out of date. */
	readonly qid: string;
	/** Article titles by edition subdomain, as on `IdentityArtistLinks.titles`. */
	readonly titles: Readonly<Record<string, string>>;
	/** Set only when the home edition is NOT one of `languages`: the origin is read only for an
	 *  item that has an article outside them, so that is the one case it can always answer. */
	readonly homeLanguage: string | null;
}

/** What `prefetchEntityArticleTitles` answers. */
export interface IdentityArticleTitlesPrefetch {
	/** The item ids whose sitelinks could not be read because their request failed, in no
	 *  particular order; empty when every chunk answered. Their title lookups ask for them
	 *  alone. */
	readonly failed: readonly string[];
	/** The first failure behind `failed`; absent when nothing failed. */
	readonly error?: unknown;
}

/** What `getArticleTitles` takes. */
export interface IdentityArticleTitlesOptions extends IdentityReadOptions {
	/** An item id stored earlier for this artist: the Apple id search is skipped and this item
	 *  is read. A value that is not an item id is ignored. */
	knownQid?: string | null | undefined;
}

/** One entry of a list `disambiguateSameName` cleans: an artist search result. */
export interface IdentitySameNameCandidate {
	readonly name: string;
	/** The entry's Apple Music artist id; an entry without one is never identified. */
	readonly appleArtistId?: string | number | null | undefined;
}

/** What `disambiguateIdentitySameNameWith` takes besides the list and the lookup. */
export interface IdentitySameNameOptions<T> {
	/** May an entry that no identifier reaches be removed once a same-name sibling WAS
	 *  identified? Default: never. (Typical: `(item) => !item.artworkUrl`.) A callback that
	 *  throws removes nothing. */
	dropUnresolved?: ((item: T) => boolean) | undefined;
}

/** The id-first bridge (`createIdentityBridge`). */
export interface IdentityBridge {
	/**
	 * Apple Music artist id → Wikidata item, MBID, Wikipedia titles, active-since, origin.
	 * Never rejects for a provider failure (see `status`, `partial`, `stale`); rejects with
	 * `TypeError` for an id that is not all digits, an unknown `musicBrainzMode`, a mode
	 * other than `'off'` on a bridge without a MusicBrainz client, or a searched `artistName`
	 * that holds a lone surrogate.
	 */
	resolveArtistLinks(
		appleArtistId: string | number,
		options?: IdentityResolveOptions,
	): Promise<IdentityArtistLinksResult>;

	/** The same shape for an item id you already hold (no search). `matchedBy` is `known-qid`.
	 *  An item that does not exist answers `none`. Rejects with `TypeError` for anything that
	 *  is not an item id. */
	resolveEntityLinks(qid: string, options?: IdentityReadOptions): Promise<IdentityArtistLinksResult>;

	/**
	 * The cheap path for lists: the article titles only. Never MusicBrainz. `null` = no item,
	 * or an item without an article in the configured editions. Rejects on a failure (never
	 * cached), with `ParseError` when the sitelinks answer does not mention the item, and with
	 * `TypeError` for an id that is not all digits.
	 *
	 * Requests: none warm, 1 to 4 cold.
	 * - 1: the search finds no item, or an item without any sitelink.
	 * - 2 (search, sitelinks): every article the sitelinks read returns is in `languages`.
	 * - 3 (P495) or 4 (P495 empty, then P27): the item has an article in an edition of
	 *   `homeWikiByCountry` that is not one of `languages`. With the default table and
	 *   `languages: ['en']` that is every artist with an article in another edition of the
	 *   table; `homeWikiByCountry: false` pins the cost to 2.
	 * `knownQid` saves the search: 1 to 3. Not counted: up to two repeats of the search when
	 * the search backend answers "busy".
	 *
	 * Caches read: the Wikidata client's entries for the Apple id search, the sitelinks and
	 * the origin claims, each within its lifetime (an expired one never answers a failure);
	 * and, only when the search answered "no item", the item id a MusicBrainz-enabled
	 * `resolveArtistLinks` stored for this artist in the bridge's cache, within its lifetime
	 * or `ttl.maxStaleMs`, so an artist resolved in full once shows the same article in a
	 * list. It stores nothing of its own.
	 */
	getArticleTitles(
		appleArtistId: string | number,
		options?: IdentityArticleTitlesOptions,
	): Promise<IdentityArticleTitles | null>;

	/** The same for an item id you already hold: no search, 1 to 3 requests cold (the
	 *  sitelinks, then the origin as on `getArticleTitles`). `null` = no such item, or no
	 *  article in the configured editions. Rejects on a failure, with `ParseError` when the
	 *  sitelinks answer does not mention the item, and with `TypeError` for anything that is
	 *  not an item id. */
	getEntityArticleTitles(qid: string, options?: IdentityReadOptions): Promise<IdentityArticleTitles | null>;

	/**
	 * Reads the sitelinks of many item ids ahead of their title lookups, up to 50 ids per
	 * request, into the entries `getArticleTitles` (with `knownQid`) and
	 * `getEntityArticleTitles` read: the same keys, lifetimes and freshness rule. An id with a
	 * fresh entry is not asked for again (with `refresh`, every id is). Then each title lookup
	 * of such an item costs only its origin claims, when it needs them.
	 *
	 * A repeated id counts once. The ids are read in chunks of 50, each a read of its own: a
	 * chunk that fails is reported in `failed` and stores nothing, the others are stored. Never
	 * rejects for a provider failure; rejects with `TypeError` for a list that is not an array
	 * of item ids or an invalid `ticket`, with `RangeError` for an invalid `maxQueueMs`, before
	 * any request. Useless with a Wikidata client created with `cache: false`.
	 */
	prefetchEntityArticleTitles(
		qids: readonly string[],
		options?: IdentityReadOptions,
	): Promise<IdentityArticleTitlesPrefetch>;

	/** The item that carries this Apple id and its sitelink count. Wikidata only, one cached
	 *  search under the Wikidata client's own `staleOnError`. Rejects on a failure. */
	findEntityByAppleId(
		appleArtistId: string | number,
		options?: IdentityReadOptions,
	): Promise<WikidataExternalIdMatch | null>;

	/**
	 * Same-name cleanup for a search result list. Returns a copy of the input when no two
	 * entries share a name (no request). Never rejects for a provider failure: an entry whose
	 * lookup failed counts as unidentified and is never dropped because of it alone.
	 *
	 * One cached Apple id search per entry of a colliding group, Wikidata only. `priority`
	 * and `refresh` apply to those searches; with `refresh` a search that fails leaves its
	 * entry unidentified, like any failed lookup here. Rejects with `TypeError` for options
	 * that are no object or carry a field other than `dropUnresolved` and the read options.
	 */
	disambiguateSameName<T extends IdentitySameNameCandidate>(
		artists: readonly T[],
		options?: IdentitySameNameOptions<T> & IdentityReadOptions,
	): Promise<readonly T[]>;
}
