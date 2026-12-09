import type { FetchLike, Logger, UserAgentParts } from '../core/index';

export interface MusicBrainzClientConfig {
	/** REQUIRED: `name/version (contact)`, the contact being a URL or an e-mail address, as a
	 *  string or in parts. The factory throws `ConfigError` without a compliant one. It is sent
	 *  as `User-Agent`, which a browser does not let a page set: there the service sees the
	 *  browser's own string and may throttle the client as anonymous. */
	userAgent: string | UserAgentParts;
	/** Default: the platform `fetch`. */
	fetch?: FetchLike;
	/** Default: silent. */
	logger?: Logger;
	/** Start-to-start spacing of ALL requests of this client. Default 1 100 ms. A value under
	 *  1 000 is refused (`ConfigError`): above one call a second the service declines every
	 *  request of the address with 503. */
	minIntervalMs?: number;
	/** Default 6 000 ms: the service answers fast or, in a bad hour, not at all. */
	timeoutMs?: number;
	/**
	 * How long a caller waits for a pause the service asked for (`Retry-After` on a 503 or 429).
	 * Default 10 000 ms. Up to this, the next request is held until the pause ends. For a longer
	 * pause nothing is queued and nothing is sent: every call rejects with `RateLimitError` at
	 * once, `retryAfterMs` being what is left, until the pause is over. A request is never sent
	 * earlier than the service asked — with one bound: a single answer starts a pause of at
	 * most 5 minutes, so that a mistaken header cannot close the client for good.
	 */
	maxCooldownWaitMs?: number;
}

/** A URL relation of an artist: only the relation type and the target URL, which are part of
 *  the service's public-domain (CC0) core data. */
export interface MusicBrainzArtistUrlRelation {
	/** The relation type, e.g. `wikidata`, `streaming`, `official homepage`. */
	type: string;
	url: string;
	ended: boolean;
}

export interface MusicBrainzClient {
	/**
	 * Artist ids related to any of `urls`, in ONE batched URL lookup, de-duplicated, in the
	 * order of `urls`. `[]` = the service stores none of them (HTTP 404 included). At most 100
	 * URLs per call (`RangeError` above). Only well-formed UUIDs are returned, lower-cased.
	 * Rejects with `RateLimitError` for a 503 or 429, and — without a request — while a pause
	 * longer than `maxCooldownWaitMs` is in force. One attempt: nothing is retried.
	 */
	findArtistIdsByUrls(urls: readonly string[]): Promise<string[]>;

	/** The URL relations of one artist. `null` = no such artist. `mbid` must be a UUID
	 *  (`TypeError` otherwise: it becomes a path segment). */
	getArtistUrlRelations(mbid: string): Promise<MusicBrainzArtistUrlRelation[] | null>;
}
