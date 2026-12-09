import type { FetchLike, Logger, UserAgentParts } from '../core/index';

/** `high`: a read a person is waiting on. `normal`: bulk and fan-out reads (the default).
 *  A freed lane slot goes to the oldest `high` waiter first; first come first served within
 *  a priority. A running request is never pre-empted. */
export type WikimediaRequestPriority = 'high' | 'normal';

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
	/** Minimum start-to-start spacing inside a lane. Default 250 ms (4 requests a second, under
	 *  the published 5). `0` switches the spacing off. */
	minIntervalMs?: number;
	/** Rolling budget across all lanes. Default 180, under the published 200 a minute. */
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
	 *  not sent: it rejects with `RateLimitError` at once. Default 10 000 ms. */
	maxCooldownWaitMs?: number;
	/** Action API only: a request answered slower than `thresholdMs` holds the next one back
	 *  for `pauseMs` (the provider's rule for expensive requests). Defaults 1 000 / 5 000.
	 *  The client can only measure time to the complete answer, so a slow connection triggers
	 *  it too; `false` switches the rule off. */
	slowRequest?: { thresholdMs?: number; pauseMs?: number } | false;
}

export interface WikimediaRequestOptions {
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
	 * The lane follows from the URL: `/w/api.php` is the Action lane, a metrics path on
	 * wikimedia.org the metrics lane, everything else the REST lane.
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
