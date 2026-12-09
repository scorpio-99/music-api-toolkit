import {
	HttpError,
	NetworkError,
	TimeoutError,
	backoffDelay,
	requestJson,
	retry,
	sleep,
	toHttpError,
} from '../core/index';
import type { FetchLike, JsonResponse } from '../core/index';
import type { ResolvedTicketmasterConfig } from './config';
import { TICKETMASTER_PROVIDER } from './errors';
import type { TicketmasterLimiter } from './limiter';
import type {
	TicketmasterQuotaSnapshot,
	TicketmasterRateLimitEvent,
	TicketmasterRequestPriority,
} from './model';
import { queryString } from './params';
import type { TicketmasterParams } from './params';
import { classifyThrottle, parseTicketmasterRateLimitHeaders } from './rate-limit';

export interface TicketmasterRequestOptions {
	priority?: TicketmasterRequestPriority;
	/** Resolve `null` for 404 / 410 instead of throwing: the single-resource endpoints, where
	 *  those two statuses (and nothing else) mean "gone". */
	goneIsNull?: boolean;
}

export interface TicketmasterTransport {
	/** The parsed body of `GET <baseUrl><path>?<params>`. Every failure throws; none becomes
	 *  an empty result (that would be cached and read as "nothing there"). */
	get(path: string, params: TicketmasterParams, options?: TicketmasterRequestOptions): Promise<unknown>;
	/** The last reading of the rate-limit headers, or `null`. */
	quota: () => TicketmasterQuotaSnapshot | null;
}

/**
 * THE request function of a client instance. Order: limiter slot, fetch with timeout,
 * rate-limit headers, 429 classification, status mapping. A call that bypassed the limiter
 * or the 429 handling would overrun the key for every other call of the instance.
 *
 * The API key exists in the URL handed to `fetch` and nowhere else: errors, log lines and
 * callback payloads carry the path only.
 */
export function createTicketmasterTransport(
	config: ResolvedTicketmasterConfig,
	fetch: FetchLike,
	limiter: TicketmasterLimiter,
): TicketmasterTransport {
	const { apiKey, logger, rateLimit } = config;
	const encodedKey = encodeURIComponent(apiKey);
	let lastQuota: TicketmasterQuotaSnapshot | null = null;

	function scrub(value: string): string {
		return value.split(apiKey).join('[key]').split(encodedKey).join('[key]');
	}

	// A fetch implementation may put the full URL into its rejection. The message core writes
	// is already redacted; the `cause` is not.
	function scrubbed(error: unknown): unknown {
		if (!(error instanceof NetworkError)) return error;
		const cause: unknown = error.cause;
		const detail = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
		if (!detail.includes(apiKey) && !detail.includes(encodedKey)) return error;
		return new NetworkError(error.message, {
			provider: TICKETMASTER_PROVIDER,
			cause: new Error(scrub(detail)),
		});
	}

	// A callback of the caller must never fail a request.
	function notify<T>(name: string, callback: ((value: T) => void) | undefined, value: T): void {
		if (callback === undefined) return;
		try {
			callback(value);
		} catch (error) {
			logger.warn(`ticketmaster: the \`${name}\` callback threw`, {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	function readQuota(response: JsonResponse): void {
		const reading = parseTicketmasterRateLimitHeaders(response.headers, Date.now());
		if (reading === null) return;
		lastQuota = reading;
		notify('onQuota', config.onQuota, reading);
	}

	/** One request through the limiter, re-sent after a per-second 429. */
	async function send(
		path: string,
		url: string,
		priority: TicketmasterRequestPriority,
	): Promise<JsonResponse> {
		for (let attempt = 0; ; attempt++) {
			await limiter.acquire(priority);
			let response: JsonResponse;
			try {
				response = await requestJson(fetch, {
					provider: TICKETMASTER_PROVIDER,
					url,
					timeoutMs: config.timeoutMs,
				});
			} catch (error) {
				throw scrubbed(error);
			}
			readQuota(response);
			logger.debug(`ticketmaster: GET ${path} answered ${String(response.status)}`);
			if (response.status !== 429) return response;

			const { kind, errorCode } = classifyThrottle(response.data);
			const event: TicketmasterRateLimitEvent = { kind, errorCode, path, willRetry: false };
			if (kind === 'quota') {
				const header = response.headers.get('Rate-Limit-Reset');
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
			event.willRetry = attempt < rateLimit.maxThrottleRetries;
			logger.warn(`ticketmaster: 429 (${kind}) on ${path}`, { errorCode, willRetry: event.willRetry });
			notify('onRateLimit', config.onRateLimit, event);
			if (!event.willRetry) {
				throw toHttpError({ provider: TICKETMASTER_PROVIDER, url }, response, errorCode ?? undefined);
			}
			// The slot is free during the wait, and the re-send queues like any other request.
			await sleep(rateLimit.throttleRetryBaseMs * (attempt + 1));
		}
	}

	// Re-sent: 5xx, a timeout, a failed connection. Not re-sent: every 4xx (a 429 has its own
	// loop above, and a spent quota or a bad key does not heal in a second).
	function transientDelay(error: unknown, attempt: number): number | null {
		const transient =
			error instanceof TimeoutError ||
			error instanceof NetworkError ||
			(error instanceof HttpError && error.status >= 500);
		return transient ? backoffDelay(attempt) : null;
	}

	async function get(
		path: string,
		params: TicketmasterParams,
		options?: TicketmasterRequestOptions,
	): Promise<unknown> {
		const url = `${config.baseUrl}${path}?${queryString({ apikey: apiKey, ...params })}`;
		const priority = options?.priority ?? 'foreground';
		return retry(
			async () => {
				const response = await send(path, url, priority);
				if (response.ok) return response.data;
				if (options?.goneIsNull === true && (response.status === 404 || response.status === 410))
					return null;
				const { errorCode } = classifyThrottle(response.data);
				throw toHttpError({ provider: TICKETMASTER_PROVIDER, url }, response, errorCode ?? undefined);
			},
			{ attempts: config.transientRetries + 1, delay: transientDelay },
		);
	}

	return { get, quota: () => lastQuota };
}
