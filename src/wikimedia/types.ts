import type {
	FetchLike,
	Logger,
	QueueTicket,
	RequestPriority,
	StallBreakerOptions,
	ThrottleOptions,
	UserAgentParts,
} from '../core/index';

export interface WikimediaLimitsConfig {
	/** Requests at once on the Action API (`/w/api.php`), counted across EVERY host,
	 *  wikidata.org included. Default 1: the published concurrency limit for unauthenticated
	 *  requests, read strictly (one lane for all hosts, not one per host). A positive
	 *  integer. */
	actionConcurrency?: number | undefined;
	/** Requests at once on the REST endpoints other than metrics. Default 2. The published
	 *  concurrency limit for unauthenticated REST requests is 3, and the metrics endpoints are
	 *  served under the same REST rule: the defaults keep REST and metrics at 3 together
	 *  (`restConcurrency` 2 + `metricsConcurrency` 1). A positive integer; raising either takes
	 *  the sum above the published limit. */
	restConcurrency?: number | undefined;
	/** Requests at once on the metrics endpoints (`wikimedia.org/api/rest_v1/metrics/…`,
	 *  pageviews included). Default 1, counted with `restConcurrency` against the published
	 *  REST limit of 3. A positive integer. */
	metricsConcurrency?: number | undefined;
	/** Minimum start-to-start spacing inside ONE lane, between the requests as sent: also when a
	 *  shared budget held a request back, the next one of its lane leaves no sooner than this
	 *  after it. Default 250 ms; a non-negative number, `0` switches the spacing off. It smooths
	 *  a lane's burst; it does not bound the client, because the lanes run side by side —
	 *  `requestsPerSecond` does. The gap actually kept is a few milliseconds longer (the rate
	 *  limiter's margin against coarse clocks). */
	minIntervalMs?: number | undefined;
	/** Requests started in ANY span of one second, wherever it begins, counted across ALL
	 *  lanes. Default 4: the provider asks unauthenticated clients to stay below 5 requests a
	 *  second, read here as a limit on the client as a whole, not per API. A positive integer,
	 *  or `false` for no per-second budget (for a client whose pace is set elsewhere: an
	 *  authenticated or agreed rate, a proxy that paces). Counted when a request's turn is
	 *  handed out, on the device's clock: what the server counts also depends on the network
	 *  in between. */
	requestsPerSecond?: number | false | undefined;
	/** Requests started in any span of one minute, counted across all lanes. Default 180. The
	 *  provider asks for at most 200 a minute from unauthenticated requests that carry a
	 *  compliant User-Agent; the default stays a tenth below it, because the server counts on
	 *  its own clock and by arrival, so a full minute sent here can arrive as more than 200 in
	 *  a minute there, and because everything else behind the same address counts against the
	 *  same figure. A positive integer, or `false` for no per-minute budget. */
	requestsPerMinute?: number | false | undefined;
	/** Requests at once across ALL lanes. Default `false`: none beyond the lane ceilings,
	 *  which add up to 4 with the defaults (action 1, REST 2, metrics 1). A positive integer
	 *  puts one ceiling over the three lanes (each lane keeps its own); a freed place goes to
	 *  the oldest waiter of the highest priority, whatever its lane. The provider names
	 *  concurrency limits per API, not in total: this ceiling is for a caller with a budget of
	 *  its own (a metered connection, a device that should hold few sockets open). */
	maxConcurrent?: number | false | undefined;
}

export interface WikimediaClientConfig {
	/** REQUIRED, no default: `name/version (contact)`, the contact being a URL or an e-mail
	 *  address, as a string or in parts. The factory throws `ConfigError` without a compliant
	 *  one and for a browser-like or HTTP-library string: Wikimedia answers a request without
	 *  a User-Agent, or with a generic one, with HTTP 403. It is sent as `User-Agent` AND as
	 *  `Api-User-Agent`, because a browser silently drops the first. */
	userAgent: string | UserAgentParts;
	/** Default: the platform `fetch`, looked up when the factory runs; `ConfigError` when the
	 *  runtime has none. */
	fetch?: FetchLike | undefined;
	/** Default: silent. A logger that throws, or an `async` one that rejects, never fails a
	 *  request: what it throws is dropped. */
	logger?: Logger | undefined;
	/** Budget of one request, headers and body, from the moment it is sent. Default 15 000 ms;
	 *  a positive number. Without one a stalled connection holds its lane slot for as long as
	 *  the platform lets it. The time a request waits for its turn is not part of it: that is
	 *  `maxQueueMs`. */
	timeoutMs?: number | undefined;
	/** The longest a request waits for its turn (lane slot, spacing, budgets, a pause) before it
	 *  is sent. One that has not been sent by then is taken out of the queue and rejects with
	 *  `TimeoutError` (`queued: true`) without a request. Default `false`: no bound (a request
	 *  waits for as long as the budgets make it; the 181st request of a minute waits for the
	 *  minute to end). A positive number, or `false`. Each read may set its own. */
	maxQueueMs?: number | false | undefined;
	/** After `failures` requests of one lane in a row timed out or lost their connection, the
	 *  lane refuses every request for `cooldownMs` with `StalledError`, without sending it
	 *  (core's `createStallBreaker`). Default `{ failures: 2, cooldownMs: 10 000 }`; `false`
	 *  switches it off. Without it, ten reads queued behind a host that accepts and never
	 *  answers fail one timeout apart, the last minutes after the first. The lanes break
	 *  separately: a hanging Action API does not close the REST lane. */
	stallBreaker?: StallBreakerOptions | false | undefined;
	/** Overridable ceilings; the defaults are at or below the published limits for
	 *  unauthenticated requests. This library does not check a raised value against them. A
	 *  budget that can be switched off takes `false` for it. */
	limits?: WikimediaLimitsConfig | undefined;
	/**
	 * The pause every lane takes after a throttle answer (429, 503, `ratelimited`, `maxlag`).
	 * This client sends each request ONCE and never re-sends: the pause holds back the
	 * requests that come next.
	 * - `baseDelayMs`: the first pause when the answer names no `Retry-After`. Default 5 000 ms,
	 *   the provider's "wait at least 5 seconds"; a non-negative number.
	 * - `maxDelayMs`: the ceiling of that pause, which doubles per consecutive throttle answer
	 *   and returns to `baseDelayMs` after the first answered request. Default 60 000 ms; a
	 *   non-negative number.
	 * - `maxPauseMs`: the longest pause ONE answer can start, whatever its `Retry-After` says.
	 *   Default 300 000 ms; a positive number. A mistaken or hostile header (a date decades
	 *   ahead) would otherwise close the client for the life of the process; the rejected
	 *   request's error carries the server's own, unbounded figure.
	 * - `maxWaitMs`: a request that would have to wait longer than this for a pause to end is
	 *   not queued and not sent: it rejects with `RateLimitError` at once, `retryAfterMs` being
	 *   what is left of the pause. One already queued behind a running request of its lane is
	 *   refused when that request ends. Default 10 000 ms; a non-negative number, `0` never waits.
	 */
	throttle?: ThrottleOptions | undefined;
	/** Action API only: after a request that took longer than `thresholdMs` the next one is
	 *  held back for `pauseMs` (the provider's rule for expensive requests). Defaults
	 *  1 000 / 5 000; both non-negative numbers. A request that timed out or lost its
	 *  connection after the threshold counts too: it is the slowest kind. The client can only
	 *  measure the time to the complete answer, so a slow connection triggers it as well;
	 *  `false` switches the rule off. */
	slowRequest?: WikimediaSlowRequestConfig | false | undefined;
}

/** `WikimediaClientConfig.slowRequest`. */
export interface WikimediaSlowRequestConfig {
	/** Default 1 000 ms; a non-negative number. */
	thresholdMs?: number | undefined;
	/** Default 5 000 ms; a non-negative number. */
	pauseMs?: number | undefined;
}

export interface WikimediaReadOptions {
	/** Default `normal` (see `RequestPriority`). Any other value than the three rejects with
	 *  `TypeError`. A freed lane slot and every turn of the shared budgets go to a waiter of
	 *  the highest priority. */
	priority?: RequestPriority | undefined;
	/** Overrides the client's `timeoutMs` for this request. Default: the client's; a positive
	 *  number (`RangeError` otherwise, `null` included). */
	timeoutMs?: number | undefined;
	/** The logical call this request belongs to (core's `createQueueTicket`): within its
	 *  priority it is served in the order of the call, so a call that sends several requests one
	 *  after the other keeps its place instead of queueing behind every call that started after
	 *  it. Pass the same ticket to every request of one call. Default: none, the request is
	 *  placed like a call of its own. Anything but a ticket rejects with `TypeError`. */
	ticket?: QueueTicket | undefined;
	/** Overrides the client's `maxQueueMs` for this request: a positive number, or `false` for
	 *  no bound (`RangeError` otherwise). */
	maxQueueMs?: number | false | undefined;
}

export interface WikimediaClient {
	/**
	 * THE request for every Wikimedia host. Holds a lane slot for the request AND the body read.
	 * Resolves the parsed JSON, or `null` for HTTP 404 (a definitive "no such page / no data").
	 * Rejects (never `null`) for 403, 408, 429, 5xx, every other 4xx, a network failure, a
	 * timeout and invalid JSON; on the Action API path also for an `error` body under HTTP 200.
	 * Rejects with `TypeError`, before any request, for a URL that is not https on wikidata.org,
	 * wikipedia.org, wikimedia.org or a subdomain of them. One attempt: nothing is retried here.
	 * Never sends a conditional header.
	 *
	 * The lane follows from the URL: `/w/api.php` is the Action lane (also with a doubled
	 * leading slash or a trailing path, which the server routes to the same endpoint), a
	 * metrics path on wikimedia.org the metrics lane, everything else the REST lane.
	 *
	 * A 429 and a 503 reject with `RateLimitError` and pause every lane; so does every request
	 * refused while such a pause lasts longer than `throttle.maxWaitMs` (not sent; its `status`
	 * is 429 although no response exists).
	 */
	getJson<T = unknown>(url: string, options?: WikimediaReadOptions): Promise<T | null>;
	/**
	 * An Action API read on `host` (`www.wikidata.org`, `en.wikipedia.org`, …). Adds
	 * `format=json` and `origin=*`. Rejects with `WikimediaApiError` (carrying `code`) for ANY
	 * `error` body — the Action API reports failures under HTTP 200 — and with `RateLimitError`
	 * for the codes `ratelimited` and `maxlag`, which also start the pause. HTTP 404 rejects
	 * with `HttpError` here: the endpoint itself is missing, which says nothing about a page.
	 * Rejects with `TypeError`, before any request, when `params` is not an object or one of
	 * its values is not a string.
	 */
	action<T = unknown>(
		host: string,
		params: Readonly<Record<string, string>>,
		options?: WikimediaReadOptions,
	): Promise<T>;
}
