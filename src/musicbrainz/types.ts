import type {
	FetchLike,
	Logger,
	QueueTicket,
	RequestPriority,
	StallBreakerOptions,
	ThrottleOptions,
	UserAgentParts,
} from '../core/index';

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
	fetch?: FetchLike | undefined;
	/** Default: silent. A logger that throws, or an `async` one that rejects, never fails a
	 *  lookup: what it throws is dropped. */
	logger?: Logger | undefined;
	/** Start-to-start spacing of ALL requests of this client. Default 1 100 ms. A value under
	 *  1 000 is refused (`ConfigError`): above one call a second the service declines every
	 *  request of the address with 503. The gap actually kept is a few milliseconds longer
	 *  (the rate limiter's margin against coarse clocks and early timers), so the floor of
	 *  1 000 is safe to configure. */
	minIntervalMs?: number | undefined;
	/** Budget of one request, headers and body, from the moment it is sent. Default 6 000 ms; a
	 *  positive number. The service answers fast or, in a bad hour, not at all, and a stalled
	 *  request holds every call behind it. The time a lookup waits for its turn is not part of
	 *  it: that is `maxQueueMs`. */
	timeoutMs?: number | undefined;
	/** The longest a lookup waits for its turn (the one-a-second spacing, the request before
	 *  it, a pause) before it is sent. One that has not been sent by then is taken out of the
	 *  queue and rejects with `TimeoutError` (`queued: true`) without a request. Default
	 *  `false`: no bound. A positive number, or `false`. Each lookup may set its own. */
	maxQueueMs?: number | false | undefined;
	/** After `failures` requests in a row timed out or lost their connection, every lookup is
	 *  refused for `cooldownMs` with `StalledError`, without a request (core's
	 *  `createStallBreaker`). Default `{ failures: 2, cooldownMs: 10 000 }`; `false` switches it
	 *  off. Without it, ten lookups queued behind a service that accepts and never answers fail
	 *  one timeout apart, a minute after the first. */
	stallBreaker?: StallBreakerOptions | false | undefined;
	/**
	 * The pause the service asks for (`Retry-After` on a 503 or 429). A request is never sent
	 * earlier than the service asked; without a `Retry-After` the next request simply waits for
	 * its spacing.
	 * - `maxWaitMs`: how long a caller waits for such a pause. Default 10 000 ms; a non-negative
	 *   number, `0` never waits. Up to this, the next request is held until the pause ends. For
	 *   a longer pause nothing is queued and nothing is sent: every call rejects with
	 *   `RateLimitError` at once, `retryAfterMs` being what is left, until the pause is over.
	 * - `maxPauseMs`: the longest pause one answer can start, whatever its `Retry-After` says,
	 *   so that a mistaken header cannot close the client for good. Default 300 000 ms; a
	 *   positive number.
	 */
	throttle?: Pick<ThrottleOptions, 'maxPauseMs' | 'maxWaitMs'> | undefined;
}

/** What a single lookup may set. There is no `refresh` and no `ttl`: this client stores
 *  nothing, every call is a request. A lookup identical to one in flight (the same URL) joins
 *  it and shares its answer: the options of the lookup that started it apply. */
export interface MusicBrainzReadOptions {
	/** Default `normal` (see `RequestPriority`). Any other value than the three rejects with
	 *  `TypeError`. The client sends ONE request at a time; when it is free, the next turn goes
	 *  to a waiter of the highest priority. */
	priority?: RequestPriority | undefined;
	/** Overrides the client's `timeoutMs` for this request. Default: the client's; a positive
	 *  number (`RangeError` otherwise). */
	timeoutMs?: number | undefined;
	/** The logical call this lookup belongs to (core's `createQueueTicket`): within its
	 *  priority it is served in the order of the call, so a call that makes several lookups
	 *  (and requests to other clients) one after the other keeps its place. Default: none.
	 *  Anything but a ticket rejects with `TypeError`. */
	ticket?: QueueTicket | undefined;
	/** Overrides the client's `maxQueueMs` for this lookup: a positive number, or `false` for no
	 *  bound (`RangeError` otherwise). */
	maxQueueMs?: number | false | undefined;
}

/** A URL relation of an artist: only the relation type and the target URL, which are part of
 *  the service's CC0 core data. */
export interface MusicBrainzArtistUrlRelation {
	/** The relation type, e.g. `wikidata`, `streaming`, `official homepage`. */
	readonly type: string;
	readonly url: string;
	/** The relation has an end date or is marked ended. */
	readonly ended: boolean;
}

export interface MusicBrainzClient {
	/**
	 * Artist ids related to any of `urls`, in ONE batched URL lookup, de-duplicated, in the
	 * order of `urls`. `[]` = the service stores none of them (HTTP 404 included). At most 100
	 * URLs per call (`RangeError` above). Only well-formed UUIDs are returned, lower-cased.
	 * Rejects with `RateLimitError` for a 503 or 429, and — without a request — while a pause
	 * longer than `throttle.maxWaitMs` is in force; with `ParseError` for an ok answer that is
	 * not the document asked for. One attempt: nothing is retried, so there
	 * is no `retry` option; a caller that wants a second attempt makes a second call.
	 */
	findArtistIdsByUrls(
		urls: readonly string[],
		options?: MusicBrainzReadOptions,
	): Promise<readonly string[]>;

	/** The URL relations of one artist. `null` = no such artist. `mbid` must be a UUID
	 *  (`TypeError` otherwise: it becomes a path segment). Rejects like `findArtistIdsByUrls`. */
	getArtistUrlRelations(
		mbid: string,
		options?: MusicBrainzReadOptions,
	): Promise<readonly MusicBrainzArtistUrlRelation[] | null>;
}
