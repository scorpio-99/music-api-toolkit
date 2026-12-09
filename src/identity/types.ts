import type { Cache, Logger } from '../core/index';
import type { MusicBrainzClient } from '../musicbrainz/index';
import type { WikidataClient, WikidataExternalIdMatch } from '../wikidata/index';
import type { WikimediaRequestPriority } from '../wikimedia/index';

export interface IdentityBridgeConfig {
	/** The Wikidata readers. Every Wikimedia request of the bridge goes through this client and
	 *  so through the one gate behind it; the bridge creates no client of its own. */
	wikidata: WikidataClient;
	/** Without it every `musicBrainz` mode other than `'off'` rejects with `TypeError`. */
	musicbrainz?: MusicBrainzClient;
	/** Default: an in-memory cache of this bridge's own. `false`: nothing is stored, only
	 *  concurrent identical resolves are still joined. */
	cache?: Cache | false;
	/** Default: silent. */
	logger?: Logger;
	/**
	 * Wikipedia editions (subdomains: `en`, `pt`, `zh-min-nan`) whose article titles a result
	 * carries, in preference order; also the label language order (origin country) and, first
	 * entry, the language of the name search. Default `['en']`.
	 *
	 * Results are keyed by the edition's real subdomain, so `titles[key]` always builds a valid
	 * URL: `be-x-old` is read as `be-tarask` and `nb` as `no`. Labels and the name search are
	 * asked in the edition's language code where the two differ (`zh-classical` → `lzh`,
	 * `zh-min-nan` → `nan`, `zh-yue` → `yue`, `bat-smg` → `sgs`, `fiu-vro` → `vro`,
	 * `roa-rup` → `rup`, `no` → `nb`, `simple` → `en`); all but the last two pairs are
	 * unverified against the live API.
	 */
	languages?: readonly string[];
	/**
	 * Country item (the P495 / P27 value) → the Wikipedia edition of that country. When the
	 * artist's country is listed and the artist has an article there, `titles` carries it too
	 * and `homeLanguage` names it. Default `DEFAULT_HOME_WIKI_BY_COUNTRY`; pass your own table
	 * (spread the default to extend it) or `false` for none.
	 */
	homeWikiByCountry?: Readonly<Record<string, string>> | false;
	/** Apple Music storefronts whose artist-URL form is asked of MusicBrainz, which stores the
	 *  URL in the form of the artist's home storefront. Default `DEFAULT_APPLE_STOREFRONTS`. */
	appleStorefronts?: readonly string[];
	/** Lifetimes of the bridge's own entries; every field is optional. */
	ttl?: Partial<IdentityTtlConfig>;
}

export interface IdentityTtlConfig {
	/**
	 * Identifier results, hits and definitive misses alike, and the MusicBrainz lookups behind
	 * them. Default 7 days. One lifetime for both, so a real miss is not pinned longer than a
	 * hit.
	 *
	 * It governs the bridge's entries only. The Apple id search underneath is cached by the
	 * Wikidata client for ITS `ttl.readsMs` (default 7 days), a "no item" answer included: to
	 * let a newly bridged artist be found sooner, lower both, or call with `refresh`.
	 */
	linksMs: number;
	/** Name-match verdicts (a match, or "no acceptable entity"), each stored for the name it
	 *  was reached with. Default 24 hours: a guess the identifier routes must get the chance
	 *  to replace. */
	nameMatchMs: number;
	/**
	 * How old a stored complete result may be to answer a failed lookup as `stale`, measured
	 * from when it was stored. Default 30 days: an artist's item, MBID and article titles change
	 * rarely, so a month-old copy is still a far better answer than none, and 30 days is also
	 * what the in-memory cache keeps (`maxStaleMs`), so the default changes nothing there and
	 * bounds a persistent cache that keeps entries for good. Beyond it the lookup is `failed`
	 * (or `partial`). 0: a failure is never answered from a stored copy.
	 */
	maxStaleMs: number;
}

/** How the item was reached. `name` is the opt-in guess; everything else is an identifier. */
export type IdentityMatchedBy = 'apple-id' | 'musicbrainz' | 'known-qid' | 'name';

export interface ArtistLinks {
	wikidataQid: string | null;
	/** MusicBrainz artist id: the item's P434 first, the MusicBrainz lookup second. ALWAYS
	 *  `null` when `matchedBy` is `name`. */
	mbid: string | null;
	/** Year of P571 (a group's inception), else of P2031 (a person's work period start). */
	activeSince: number | null;
	/** P495 (country of origin), else P27 (citizenship): the item and its label in `languages`. */
	origin: { qid: string; label: string | null } | null;
	/** Wikipedia article titles by edition: the configured `languages` that exist, plus the
	 *  home edition when there is one. */
	titles: Record<string, string>;
	/** The key in `titles` that is the artist's home-country edition, when the country is in
	 *  the table and that article exists (it may also be one of `languages`). */
	homeLanguage: string | null;
	/** `null` exactly when `wikidataQid` is `null`. `name`: do not persist these ids and do not
	 *  seed another identity lookup with them. */
	matchedBy: IdentityMatchedBy | null;
}

export interface ArtistLinksResult {
	/** `found` (an item) and `none` (definitively no item) are answers. `failed`: no route
	 *  answered; the nulls in `links` are no statement about the artist and nothing was cached. */
	status: 'found' | 'none' | 'failed';
	links: ArtistLinks;
	/** The titles are in, an optional read (MBID, active-since, origin) failed: only those
	 *  nulls are no statement. Never cached; the next call repeats the failed reads only. */
	partial: boolean;
	/** The item a stored id has to be replaced with: `knownQid` no longer leads to an article
	 *  and an IDENTIFIER route found this item, or the asked item redirects to it. */
	correctedQid?: string;
	/**
	 * `true`: the lookup failed, or an optional read did, and `links` is the last COMPLETE
	 * result stored for this artist — possibly past its lifetime, never older than
	 * `ttl.maxStaleMs` — instead of a `failed` or partial one. `error` carries the failure and
	 * `staleAgeMs` the copy's age. Only a stored result with an item ever answers this way,
	 * never a stored "none"; never with `refresh`. Absent otherwise.
	 */
	stale?: boolean;
	/** With `stale: true` only: the time since the copy in `links` was stored, in ms. */
	staleAgeMs?: number;
	/** The failure behind `failed`, `partial` or `stale`, for logging. */
	error?: unknown;
}

export type IdentityMusicBrainzMode =
	/** Wikidata only. The only mode fit for lists and grids. */
	| 'off'
	/** Ask MusicBrainz only when no item carries the Apple id. */
	| 'when-unbridged'
	/** As above, and also for the MBID of an item that has no P434. */
	| 'when-unbridged-or-no-mbid';

export interface IdentityReadOptions {
	/** Default `normal`. */
	priority?: WikimediaRequestPriority;
	/**
	 * `true`: go to the network. Stored answers are skipped — the bridge's own entries and the
	 * Wikidata and MusicBrainz reads below them — and replaced by what comes back. A failure
	 * SURFACES: `resolveArtistLinks` / `resolveEntityLinks` answer `failed` (or `partial`) and
	 * never `stale`; `getArticleTitles` / `findEntityByAppleId` reject. Without it, a stored
	 * answer within its lifetime is returned without a request.
	 */
	refresh?: boolean;
}

export interface IdentityResolveOptions extends IdentityReadOptions {
	/** Default `'off'`. */
	musicBrainz?: IdentityMusicBrainzMode;
	/** An item id stored earlier for this artist: used without any search while it still yields
	 *  an article in the configured editions; otherwise the identifier routes run. A value that
	 *  is not an item id is ignored. */
	knownQid?: string | null;
	/** The opt-in guess by name. Default `false`. Needs `artistName`; without a usable name the
	 *  route stays closed. Use it only where a wrong article is tolerable and visible to a
	 *  person, and persist nothing from it. */
	allowNameMatch?: boolean;
	/**
	 * The artist name exactly as Apple Music spells it. A verdict is stored per name (compared
	 * without case, diacritics and outer whitespace), so a corrected or localised name gets its
	 * own answer. A function is called at most once per call, and only when the name is needed:
	 * when the name route opens, or — in a MusicBrainz mode, before MusicBrainz is asked, unless
	 * the Apple id search of this call named an item or failed — to look for a stored match.
	 */
	artistName?: string | (() => Promise<string | null | undefined>);
}

export interface ArtistArticleTitles {
	qid: string;
	titles: Record<string, string>;
	/** Set only when the home edition is NOT one of `languages`: the origin is read only for an
	 *  item that has an article outside them, so that is the one case it can always answer. */
	homeLanguage: string | null;
}

export interface SameNameCandidate {
	name: string;
	appleArtistId?: string | number | null;
}

export interface SameNameOptions<T> {
	/** May an entry that no identifier reaches be removed once a same-name sibling WAS
	 *  identified? Default: never. (Typical: `(item) => !item.artworkUrl`.) */
	dropUnresolved?: (item: T) => boolean;
}

export interface IdentityBridge {
	/**
	 * Apple Music artist id → Wikidata item, MBID, Wikipedia titles, active-since, origin.
	 * Never rejects for a provider failure (see `status`, `partial`, `stale`); rejects with `TypeError` for an id
	 * that is not all digits, an unknown `musicBrainz` mode, or a mode other than `'off'` on a
	 * bridge without a MusicBrainz client.
	 */
	resolveArtistLinks(
		appleArtistId: string | number,
		options?: IdentityResolveOptions,
	): Promise<ArtistLinksResult>;

	/** The same shape for an item id you already hold (no search). `matchedBy` is `known-qid`.
	 *  An item that does not exist answers `none`. Rejects with `TypeError` for anything that
	 *  is not an item id. */
	resolveEntityLinks(qid: string, options?: IdentityReadOptions): Promise<ArtistLinksResult>;

	/**
	 * The cheap path for lists: the article titles only. Two requests cold for most artists
	 * (search, sitelinks), a third and fourth (origin, citizenship) only when the item has an
	 * article outside `languages`; none warm; never MusicBrainz. `null` = no item, or an item
	 * without an article in the configured editions. Rejects on a failure (never cached).
	 *
	 * Caches read: the Wikidata client's entries for the Apple id search, the sitelinks and
	 * the origin claims, each within its lifetime (an expired one never answers a failure);
	 * and, only when the search answered "no item", the item id a MusicBrainz-enabled
	 * `resolveArtistLinks` stored for this artist in the bridge's cache — at any age, so an
	 * artist resolved in full once shows the same article in a list. It stores nothing of its
	 * own.
	 */
	getArticleTitles(
		appleArtistId: string | number,
		options?: IdentityReadOptions & { knownQid?: string | null },
	): Promise<ArtistArticleTitles | null>;

	/** The item that carries this Apple id and its sitelink count. Wikidata only, one cached
	 *  search. Rejects on a failure. */
	findEntityByAppleId(
		appleArtistId: string | number,
		options?: IdentityReadOptions,
	): Promise<WikidataExternalIdMatch | null>;

	/**
	 * Same-name cleanup for a search result list. Returns the input array itself when no two
	 * entries share a name (no request). Never rejects for a provider failure: an entry whose
	 * lookup failed counts as unidentified and is never dropped because of it alone.
	 */
	disambiguateSameName<T extends SameNameCandidate>(
		artists: readonly T[],
		options?: SameNameOptions<T>,
	): Promise<T[]>;
}
