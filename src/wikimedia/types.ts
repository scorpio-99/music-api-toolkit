import type { FetchLike, Logger, UserAgentParts } from '../core/index';

/** `high`: a read a person is waiting on. `normal`: bulk and fan-out reads (the default).
 *  `low`: background work that may wait behind everything else. A freed lane slot and every
 *  turn of the shared budgets go to the oldest waiter of the highest priority; first come
 *  first served within a priority. A running request is never pre-empted, and a `low` request
 *  can wait for as long as higher ones keep arriving. */
export type WikimediaRequestPriority = 'high' | 'normal' | 'low';

export interface WikimediaLimits {
	/** Requests at once on the Action API (`/w/api.php`), counted across EVERY host,
	 *  wikidata.org included. Default 1: the published ceiling for a client without an
	 *  agreement, read strictly (one lane for all hosts, not one per host). */
	actionConcurrency?: number;
	/** Requests at once on everything else (REST endpoints). Default 3, the published ceiling
	 *  for a client without an agreement. */
	restConcurrency?: number;
	/** Requests at once on the metrics endpoints (`wikimedia.org/api/rest_v1/metrics/…`,
	 *  pageviews included). Default 1: per the Analytics API documentation a client waits for
	 *  each answer before it sends the next request. */
	metricsConcurrency?: number;
	/** Minimum start-to-start spacing inside ONE lane. Default 250 ms. `0` switches the spacing
	 *  off. It smooths a lane's burst; it does not bound the client, because the lanes run side
	 *  by side — `requestsPerSecond` does. */
	minIntervalMs?: number;
	/** Requests started in any one second, counted across ALL lanes. Default 4: the published
	 *  ceiling for a client without an agreement is "below 5 requests a second" for the client
	 *  as a whole, not per API. A positive integer; there is no switch to turn it off. */
	requestsPerSecond?: number;
	/** Requests started in any one minute, counted across all lanes. Default 180, under the
	 *  published 200 a minute. */
	requestsPerMinute?: number;
}

export interface WikimediaClientConfig {
	/** REQUIRED: `name/version (contact)`, the contact being a URL or an e-mail address, as a
	 *  string or in parts. The factory throws `ConfigError` without a compliant one and for a
	 *  browser-like or HTTP-library string: Wikimedia answers generic clients 403. It is sent as
	 *  `User-Agent` AND as `Api-User-Agent`, because a browser silently drops the first. */
	userAgent: string | UserAgentParts;
	/** Default: the platform `fetch`. */
	fetch?: FetchLike;
	/** Default: silent. */
	logger?: Logger;
	/** Budget of one request, headers and body. Default 15 000 ms. */
	timeoutMs?: number;
	/** Overridable ceilings; the defaults are the published limits for clients without an
	 *  agreement. Raise them only with an agreement that allows it. */
	limits?: WikimediaLimits;
	/** The pause after a 429/503 that names no `Retry-After`: `baseMs`, doubled per consecutive
	 *  throttle up to `maxMs`, back to `baseMs` after the first answered request.
	 *  Defaults 5 000 / 60 000. */
	backoff?: { baseMs?: number; maxMs?: number };
	/** A request that would have to wait longer than this for a pause to end is not queued and
	 *  not sent: it rejects with `RateLimitError` at once, `retryAfterMs` being what is left of
	 *  the pause. Default 10 000 ms. */
	maxCooldownWaitMs?: number;
	/** The longest pause ONE throttle answer can start, whatever its `Retry-After` says.
	 *  Default 300 000 ms (5 minutes). A mistaken or hostile header (a date decades ahead)
	 *  would otherwise close the client for the life of the process. After the bounded pause
	 *  the next request is sent; a server that still declines starts the next pause. The
	 *  rejected request's error carries the server's own, unbounded figure. */
	maxCooldownMs?: number;
	/** Action API only: after a request that took longer than `thresholdMs` the next one is
	 *  held back for `pauseMs` (the provider's rule for expensive requests). Defaults
	 *  1 000 / 5 000. A request that timed out or lost its connection after the threshold
	 *  counts too: it is the slowest kind. The client can only measure the time to the
	 *  complete answer, so a slow connection triggers it as well; `false` switches the rule
	 *  off. */
	slowRequest?: { thresholdMs?: number; pauseMs?: number } | false;
}

export interface WikimediaRequestOptions {
	/** Default `normal`. Any other value than the three rejects with `TypeError`. */
	priority?: WikimediaRequestPriority;
	/** Overrides the client's `timeoutMs` for this request. */
	timeoutMs?: number;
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
	 * refused while such a pause lasts longer than `maxCooldownWaitMs` (not sent; its `status`
	 * is 429 although no response exists).
	 */
	getJson<T>(url: string, options?: WikimediaRequestOptions): Promise<T | null>;
	/**
	 * An Action API read on `host` (`www.wikidata.org`, `en.wikipedia.org`, …). Adds
	 * `format=json` and `origin=*`. Rejects with `WikimediaApiError` (carrying `code`) for ANY
	 * `error` body — the Action API reports failures under HTTP 200 — and with `RateLimitError`
	 * for the codes `ratelimited` and `maxlag`, which also start the pause. HTTP 404 rejects
	 * with `HttpError` here: the endpoint itself is missing, which says nothing about a page.
	 */
	action<T>(host: string, params: Record<string, string>, options?: WikimediaRequestOptions): Promise<T>;
}
