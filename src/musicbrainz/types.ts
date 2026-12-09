import type { FetchLike, Logger, UserAgentParts } from '../core/index';

/** `high`: a read a person is waiting on. `normal`: bulk and fan-out reads (the default).
 *  `low`: background work that may wait behind everything else. The client sends ONE request
 *  at a time; when it is free, the next turn goes to the oldest waiter of the highest
 *  priority, first come first served within one. The request in flight is never pre-empted,
 *  and a `low` call can wait for as long as higher ones keep arriving. */
export type MusicBrainzRequestPriority = 'high' | 'normal' | 'low';

export interface MusicBrainzClientConfig {
	/** REQUIRED, no default: `name/version (contact)`, the contact being a URL or an e-mail
	 *  address, as a string or in parts: the form MusicBrainz asks of every client (`Application
	 *  name/<version> ( contact-url-or-email )`). The factory throws `ConfigError` without a
	 *  compliant one. It is sent as
	 *  `User-Agent`, which a browser does not let a page set: there the service sees the
	 *  browser's own string and may throttle the client as anonymous. */
	userAgent: string | UserAgentParts;
	/** Default: the platform `fetch`, looked up when the factory runs; `ConfigError` when the
	 *  runtime has none. */
	fetch?: FetchLike;
	/** Default: silent. A logger that throws, or an `async` one that rejects, never fails a
	 *  lookup: what it throws is dropped. */
	logger?: Logger;
	/** Start-to-start spacing of ALL requests of this client. Default 1 100 ms. A value under
	 *  1 000 is refused (`ConfigError`): above one call a second the service declines every
	 *  request of the address with 503. The gap actually kept is a few milliseconds longer
	 *  (the rate limiter's margin against coarse clocks and early timers), so the floor of
	 *  1 000 is safe to configure. */
	minIntervalMs?: number;
	/** Budget of one request, headers and body. Default 6 000 ms; a positive number. The
	 *  service answers fast or, in a bad hour, not at all, and a stalled request holds every
	 *  call behind it. */
	timeoutMs?: number;
	/**
	 * How long a caller waits for a pause the service asked for (`Retry-After` on a 503 or 429).
	 * Default 10 000 ms; a non-negative number, `0` never waits. Up to this, the next request is
	 * held until the pause ends. For a longer pause nothing is queued and nothing is sent: every
	 * call rejects with `RateLimitError` at once, `retryAfterMs` being what is left, until the
	 * pause is over. A request is never sent earlier than the service asked — with one bound: a
	 * single answer starts a pause of at most 5 minutes, so that a mistaken header cannot close
	 * the client for good.
	 */
	maxCooldownWaitMs?: number;
}

/** What a single lookup may set. There is no `refresh` and no `ttl`: this client stores
 *  nothing, every call is a request. */
export interface MusicBrainzReadOptions {
	/** Default `normal`. Any other value than the three rejects with `TypeError`. */
	priority?: MusicBrainzRequestPriority;
	/** Overrides the client's `timeoutMs` for this request. Default: the client's; a positive
	 *  number (`RangeError` otherwise). */
	timeoutMs?: number;
}

/** A URL relation of an artist: only the relation type and the target URL, which are part of
 *  the service's CC0 core data. */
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
	 * longer than `maxCooldownWaitMs` is in force. One attempt: nothing is retried, so there
	 * is no `retry` option; a caller that wants a second attempt makes a second call.
	 */
	findArtistIdsByUrls(urls: readonly string[], options?: MusicBrainzReadOptions): Promise<string[]>;

	/** The URL relations of one artist. `null` = no such artist. `mbid` must be a UUID
	 *  (`TypeError` otherwise: it becomes a path segment). Rejects like `findArtistIdsByUrls`. */
	getArtistUrlRelations(
		mbid: string,
		options?: MusicBrainzReadOptions,
	): Promise<MusicBrainzArtistUrlRelation[] | null>;
}
