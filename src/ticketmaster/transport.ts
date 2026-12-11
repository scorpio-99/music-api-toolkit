import {
	HttpError,
	NetworkError,
	ParseError,
	TimeoutError,
	backoffDelay,
	redactText,
	requestJson,
	retry,
	sleep,
	toHttpError,
} from '../core/index';
import type { FetchLike, JsonResponse } from '../core/index';
import { assertRetryOverride } from './arguments';
import { notifyCaller } from './callback';
import type { ResolvedTicketmasterConfig } from './config';
import { TICKETMASTER_PROVIDER } from './errors';
import type { TicketmasterLimiter } from './limiter';
import type { TicketmasterRetryConfig } from './config';
import type {
	TicketmasterQuotaSnapshot,
	TicketmasterRateLimitEvent,
	TicketmasterRequestPriority,
	TicketmasterRetryOverride,
} from './model';
import { queryString } from './params';
import type { TicketmasterParams } from './params';
import { classifyThrottle, parseTicketmasterRateLimitHeaders } from './rate-limit';
import type { TicketmasterThrottle } from './rate-limit';

export interface TicketmasterRequestOptions {
	priority?: TicketmasterRequestPriority;
	/** The read's own bounds on re-sends; each is capped by the client's. */
	retry?: TicketmasterRetryOverride;
	/** Resolve `null` for 404 / 410 instead of throwing: the single-resource endpoints, where
	 *  those two statuses (and nothing else) mean "gone". */
	goneIsNull?: boolean;
}

export interface TicketmasterTransport {
	/** The parsed body of `GET <baseUrl><path>?<params>`: a JSON object, or `null` for a gone
	 *  resource with `goneIsNull`. Every failure throws; none becomes an empty result (that
	 *  would be cached and read as "nothing there"). An ok answer whose body is not a JSON
	 *  object (`null`, a string, a number, an array) is a `ParseError`: it says nothing about
	 *  the resource. */
	get(
		path: string,
		params: TicketmasterParams,
		options?: TicketmasterRequestOptions,
	): Promise<Record<string, unknown> | null>;
	/** The last reading of the rate-limit headers, or `null`. */
	quota: () => TicketmasterQuotaSnapshot | null;
}

/**
 * THE request function of a client instance. Order: limiter slot, fetch with timeout,
 * rate-limit headers, 429 classification, status mapping. A call that bypassed the limiter
 * or the 429 handling would overrun the key for every other call of the instance.
 *
 * The API key exists in the URL handed to `fetch` and nowhere else: errors, log lines and
 * callback payloads carry the path only, and what a `fetch` implementation rejects with never
 * travels on (core's `NetworkError` keeps a redacted summary of it as `cause`, not the object).
 * The key is also handed to core BY VALUE (`secrets`), so text the library does not write (a
 * rejection message, the gateway's error code) is cleaned of it in the spellings `redactText`
 * knows (as written, percent-encoded, base64); a key cut, re-cased or otherwise transformed
 * by a server is beyond what redaction can find.
 */
export function createTicketmasterTransport(
	config: ResolvedTicketmasterConfig,
	fetch: FetchLike,
	limiter: TicketmasterLimiter,
): TicketmasterTransport {
	const { apiKey, logger } = config;
	/** The key by value, for core's redaction: what a `fetch` implementation or a server puts
	 *  into a message is then cleaned of it in every spelling, not only as part of the URL. */
	const secrets: readonly string[] = [apiKey];
	let lastQuota: TicketmasterQuotaSnapshot | null = null;

	// A callback of the caller must never fail a request, whether it throws or rejects.
	function notify<T>(name: string, callback: ((value: T) => unknown) | undefined, value: T): void {
		notifyCaller(logger, name, callback, value);
	}

	/** The 429 classification of a body, its error code with the key taken out: the code is
	 *  text a server (or a proxy behind `baseUrl`) writes, and it travels into error messages,
	 *  log lines and `onRateLimit`. */
	function classify(body: unknown, url: string): TicketmasterThrottle {
		const throttle = classifyThrottle(body);
		if (throttle.errorCode === null) return throttle;
		return { kind: throttle.kind, errorCode: redactText(throttle.errorCode, url, secrets) };
	}

	/** A header read that cannot throw past the transport: a `headers.get` of an injected
	 *  `fetch` that throws would otherwise escape as its own, unredacted error object. */
	function guardedHeaders<T>(read: () => T, url: string): T {
		try {
			return read();
		} catch (error) {
			throw new NetworkError('ticketmaster: the response headers could not be read', {
				provider: TICKETMASTER_PROVIDER,
				url,
				cause: error,
				secrets,
			});
		}
	}

	function readQuota(response: JsonResponse, url: string): TicketmasterQuotaSnapshot | null {
		const reading = guardedHeaders(
			() => parseTicketmasterRateLimitHeaders(response.headers, config.now()),
			url,
		);
		if (reading === null) return null;
		lastQuota = reading;
		notify('onQuota', config.onQuota, reading);
		return reading;
	}

	/** Which budget a 429 reports. The body decides; where it names none, headers that say
	 *  "nothing left until <a plausible reset>" are a spent day budget all the same: re-sending
	 *  that request only spends more of what is not there. */
	function throttleOf(
		response: JsonResponse,
		reading: TicketmasterQuotaSnapshot | null,
		url: string,
	): TicketmasterThrottle {
		const throttle = classify(response.data, url);
		if (
			throttle.kind === 'unknown' &&
			reading !== null &&
			reading.available <= 0 &&
			limiter.isPlausibleReset(reading.resetAt)
		) {
			return { kind: 'quota', errorCode: throttle.errorCode };
		}
		return throttle;
	}

	/** The client's policy under a read's own bounds: a call can lower a figure, never raise
	 *  it. A call argument, so a wrong type is a `TypeError` and a wrong figure a `RangeError`
	 *  (`assertRetryOverride`). */
	function policyFor(override: TicketmasterRetryOverride | undefined): TicketmasterRetryConfig {
		assertRetryOverride(override);
		if (override === undefined) return config.retry;
		function sends(name: 'attempts' | 'throttleAttempts'): number {
			const value = override?.[name];
			return value === undefined ? config.retry[name] : Math.min(value, config.retry[name]);
		}
		const { maxDelayMs } = override;
		return {
			...config.retry,
			attempts: sends('attempts'),
			throttleAttempts: sends('throttleAttempts'),
			maxDelayMs: Math.min(maxDelayMs ?? config.retry.maxDelayMs, config.retry.maxDelayMs),
		};
	}

	/** One request through the limiter, re-sent after a per-second 429. */
	async function send(
		path: string,
		url: string,
		priority: TicketmasterRequestPriority,
		retryPolicy: TicketmasterRetryConfig,
	): Promise<JsonResponse> {
		for (let attempt = 0; ; attempt++) {
			await limiter.acquire(priority);
			const response = await requestJson(fetch, {
				provider: TICKETMASTER_PROVIDER,
				url,
				timeoutMs: config.timeoutMs,
				secrets,
			});
			const reading = readQuota(response, url);
			logger.debug(`ticketmaster: GET ${path} answered ${String(response.status)}`);
			if (response.status !== 429) return response;

			const { kind, errorCode } = throttleOf(response, reading, url);
			const event: TicketmasterRateLimitEvent = { kind, errorCode, path, willRetry: false };
			if (kind === 'quota') {
				const header = guardedHeaders(() => response.headers.get('Rate-Limit-Reset'), url);
				const reset = header === null || header.trim() === '' ? undefined : Number(header);
				const error = limiter.blockForQuota(reset, url, errorCode ?? undefined);
				event.resetAt = error.resetAt;
				logger.warn(`ticketmaster: day quota spent, calls refused until the reset (${path})`, {
					resetAt: error.resetAt,
				});
				notify('onRateLimit', config.onRateLimit, event);
				throw error;
			}

			limiter.cooldown(kind);
			event.willRetry = attempt + 1 < retryPolicy.throttleAttempts;
			logger.warn(`ticketmaster: 429 (${kind}) on ${path}`, { errorCode, willRetry: event.willRetry });
			notify('onRateLimit', config.onRateLimit, event);
			if (!event.willRetry) {
				throw toHttpError({ provider: TICKETMASTER_PROVIDER, url }, response, errorCode ?? undefined);
			}
			// The slot is free during the wait, and the re-send queues like any other request.
			await sleep(Math.min(retryPolicy.throttleBaseDelayMs * (attempt + 1), retryPolicy.maxDelayMs));
		}
	}

	// Re-sent: 5xx, a timeout, a failed connection. Not re-sent: every 4xx (a 429 has its own
	// loop above, and a spent quota or a bad key does not heal in a second).
	function transientDelay(retryPolicy: TicketmasterRetryConfig) {
		return (error: unknown, attempt: number): number | null => {
			const transient =
				error instanceof TimeoutError ||
				error instanceof NetworkError ||
				(error instanceof HttpError && error.status >= 500);
			return transient
				? backoffDelay(attempt, { baseMs: retryPolicy.baseDelayMs, maxMs: retryPolicy.maxDelayMs })
				: null;
		};
	}

	async function get(
		path: string,
		params: TicketmasterParams,
		options?: TicketmasterRequestOptions,
	): Promise<Record<string, unknown> | null> {
		const url = `${config.baseUrl}${path}?${queryString({ apikey: apiKey, ...params })}`;
		const priority = options?.priority ?? 'normal';
		const retryPolicy = policyFor(options?.retry);
		return retry(
			async () => {
				const response = await send(path, url, priority, retryPolicy);
				if (response.ok) {
					const data = response.data;
					if (typeof data !== 'object' || data === null || Array.isArray(data)) {
						throw new ParseError(
							`ticketmaster: GET ${path} answered a body that is not a JSON object`,
							{
								provider: TICKETMASTER_PROVIDER,
								url,
								secrets,
							},
						);
					}
					return data as Record<string, unknown>;
				}
				if (options?.goneIsNull === true && (response.status === 404 || response.status === 410))
					return null;
				const { errorCode } = classify(response.data, url);
				throw toHttpError({ provider: TICKETMASTER_PROVIDER, url }, response, errorCode ?? undefined);
			},
			{ attempts: retryPolicy.attempts, delay: transientDelay(retryPolicy) },
		);
	}

	return { get, quota: () => lastQuota };
}
