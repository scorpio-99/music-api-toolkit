import {
	NetworkError,
	ParseError,
	RateLimitError,
	TimeoutError,
	backoffDelay,
	createQueueDeadline,
	createStallBreaker,
	redactText,
	requestJson,
	retryAfterExceeds,
	sleep,
	toHttpError,
} from '../core/internal';
import type { FetchLike, JsonResponse, QueueTicket } from '../core/internal';
import { assertRetryOverride } from './arguments';
import { notifyCaller } from './callback';
import type { ResolvedTicketmasterConfig } from './config';
import { TICKETMASTER_PROVIDER } from './errors';
import type { TicketmasterLimiter, TicketmasterTurn } from './limiter';
import type { TicketmasterRetryConfig } from './config';
import type {
	TicketmasterQuotaSnapshot,
	TicketmasterRateLimitEvent,
	TicketmasterReadOptions,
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
	/** The call the request belongs to: it keeps that call's place in the queue. */
	ticket?: QueueTicket;
	/** The read's bound on the time each request waits for its turn; default the client's. */
	maxQueueMs?: number | false;
}

/** The parts of a read's options every request of the read is sent with. */
export function requestOptionsOf(options: TicketmasterReadOptions | undefined): TicketmasterRequestOptions {
	return {
		priority: options?.priority,
		retry: options?.retry,
		ticket: options?.ticket,
		maxQueueMs: options?.maxQueueMs,
	};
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

/** The gateway's error codes are short identifiers. A longer one is cut: it is server text that
 *  travels into error messages, log lines and `onRateLimit`. */
const MAX_ERROR_CODE_LENGTH = 200;

/** A request that went out and got no answer: re-sent (`attempts`). A request that timed out
 *  while still queued was never sent, and a refusal of the stall breaker sent nothing. */
function isTransientFailure(error: unknown): boolean {
	return (error instanceof TimeoutError && !error.queued) || error instanceof NetworkError;
}

/** One sent request and the rate-limit reading of its answer. */
interface Sent {
	response: JsonResponse;
	reading: TicketmasterQuotaSnapshot | null;
}

/**
 * THE request function of a client instance. Order per send: stall breaker and shared pause
 * (refused at once when either rules the request out), limiter turn, fetch with timeout,
 * rate-limit headers, 429 classification, status mapping. A call that bypassed the limiter or
 * the 429 handling would overrun the key for every other call of the instance.
 *
 * ONE loop decides every re-send of a request, so the bounds add up instead of multiplying: a
 * request is sent at most `max(attempts, throttleAttempts)` times. A throttle answer pauses
 * EVERY request of the instance (one pause, the server's `Retry-After` when it names one); the
 * throttled request re-queues and waits that pause out in its turn, and a pause longer than
 * `retry.maxDelayMs` is not waited out by anyone: the requests are refused instead.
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
	const breaker = createStallBreaker(config.stallBreaker, {
		provider: TICKETMASTER_PROVIDER,
		subject: 'the Discovery API',
	});
	/** The status of the answer that started the shared pause in force: what a request the
	 *  pause refuses reports. */
	let pauseStatus = 429;

	// A callback of the caller must never fail a request, whether it throws or rejects.
	function notify<T>(name: string, callback: ((value: T) => unknown) | undefined, value: T): void {
		notifyCaller(logger, name, callback, value);
	}

	/** The 429 classification of a body, its error code with the key taken out and cut to a
	 *  bounded length: the code is text a server (or a proxy behind `baseUrl`) writes, and it
	 *  travels into error messages, log lines and `onRateLimit`. */
	function classify(body: unknown, url: string): TicketmasterThrottle {
		const throttle = classifyThrottle(body);
		if (throttle.errorCode === null) return throttle;
		const code = redactText(throttle.errorCode, url, secrets);
		return {
			kind: throttle.kind,
			errorCode: code.length > MAX_ERROR_CODE_LENGTH ? code.slice(0, MAX_ERROR_CODE_LENGTH) : code,
		};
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

	/** What a request the shared pause keeps back for too long rejects with: nothing was sent. */
	function refuser(url: string): (remainingMs: number) => RateLimitError {
		return (remainingMs) =>
			new RateLimitError('ticketmaster: paused after a throttle answer, request not sent', {
				provider: TICKETMASTER_PROVIDER,
				// No response exists; the status is the one that started the pause.
				status: pauseStatus,
				url,
				retryAfterMs: Math.ceil(remainingMs),
			});
	}

	/** ONE send: refused before queueing when the breaker is open or the shared pause is longer
	 *  than the request may wait, then the limiter turn (bounded by `maxQueueMs` from the moment
	 *  the send is asked for), then the request. */
	async function sendOnce(
		path: string,
		url: string,
		turn: TicketmasterTurn,
		maxQueueMs: number | false,
		maxWaitMs: number,
	): Promise<Sent> {
		const refuse = refuser(url);
		breaker.check();
		limiter.admit(refuse, maxWaitMs);
		const deadline =
			maxQueueMs === false
				? undefined
				: createQueueDeadline(maxQueueMs, {
						provider: TICKETMASTER_PROVIDER,
						subject: `GET ${path}`,
					});
		await limiter.acquire({ ...turn, deadline }, refuse);
		// The host may have stalled while this request waited.
		breaker.check();
		const response = await breaker.observe(() =>
			requestJson(fetch, {
				provider: TICKETMASTER_PROVIDER,
				url,
				timeoutMs: config.timeoutMs,
				secrets,
			}),
		);
		const reading = readQuota(response, url);
		logger.debug(`ticketmaster: GET ${path} answered ${String(response.status)}`);
		return { response, reading };
	}

	/** A 429: a spent day quota blocks the instance and throws; any other one starts (or
	 *  extends) the shared pause, and throws unless `mayResend` (asked with what is left of the
	 *  pause) allows the request another send. */
	function onThrottled(
		sent: Sent,
		path: string,
		url: string,
		mayResend: (pauseLeftMs: number) => boolean,
	): void {
		const { response, reading } = sent;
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
		const error = guardedHeaders(
			() => toHttpError({ provider: TICKETMASTER_PROVIDER, url }, response, errorCode ?? undefined),
			url,
		);
		pauseStatus = 429;
		const pauseMs = limiter.throttled(kind, error.retryAfterMs);
		event.willRetry = mayResend(limiter.pauseRemainingMs());
		logger.warn(`ticketmaster: 429 (${kind}) on ${path}, requests paused`, {
			errorCode,
			pauseMs,
			willRetry: event.willRetry,
		});
		notify('onRateLimit', config.onRateLimit, event);
		if (!event.willRetry) throw error;
	}

	async function get(
		path: string,
		params: TicketmasterParams,
		options?: TicketmasterRequestOptions,
	): Promise<Record<string, unknown> | null> {
		const url = `${config.baseUrl}${path}?${queryString({ apikey: apiKey, ...params })}`;
		const policy = policyFor(options?.retry);
		const maxQueueMs = options?.maxQueueMs === undefined ? config.maxQueueMs : options.maxQueueMs;
		const turn: TicketmasterTurn = { priority: options?.priority ?? 'normal', ticket: options?.ticket };
		const maxSends = Math.max(policy.attempts, policy.throttleAttempts);
		let failures = 0;
		let throttles = 0;
		for (let sends = 1; ; sends++) {
			const another = sends < maxSends;
			let sent: Sent;
			try {
				sent = await sendOnce(path, url, turn, maxQueueMs, policy.maxDelayMs);
			} catch (error) {
				failures += 1;
				if (!isTransientFailure(error) || !another || failures >= policy.attempts) throw error;
				// Outside the turn: the slot is free during the wait.
				await sleep(
					backoffDelay(failures - 1, {
						baseDelayMs: policy.baseDelayMs,
						maxDelayMs: policy.maxDelayMs,
					}),
				);
				continue;
			}
			const { response } = sent;

			if (response.status === 429) {
				throttles += 1;
				// Never re-sent earlier than the server asked: a pause longer than this request
				// may wait (a `Retry-After` above `maxDelayMs` included) ends the request instead.
				onThrottled(
					sent,
					path,
					url,
					(pauseLeftMs) =>
						another &&
						throttles < policy.throttleAttempts &&
						pauseLeftMs <= policy.maxDelayMs &&
						!limiter.refusing(),
				);
				// The re-send waits out the shared pause in its turn, or is refused there when
				// the pause has grown past what a request may wait.
				continue;
			}

			const error = response.ok
				? undefined
				: guardedHeaders(
						() =>
							toHttpError(
								{ provider: TICKETMASTER_PROVIDER, url },
								response,
								classify(response.data, url).errorCode ?? undefined,
							),
						url,
					);
			// A 503 that names its pause is the server declining the client: every request
			// waits, not this one alone. Every other answer ends a run of throttle answers.
			const declined = error?.status === 503 && error.retryAfterMs !== undefined;
			if (declined) {
				pauseStatus = 503;
				const pauseMs = limiter.throttled('unavailable', error.retryAfterMs);
				logger.warn(`ticketmaster: 503 on ${path}, requests paused`, { pauseMs });
			} else {
				limiter.answered();
			}

			if (error === undefined) {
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
			if (options?.goneIsNull === true && (response.status === 404 || response.status === 410)) {
				return null;
			}
			// Re-sent: a 5xx. Not re-sent: every 4xx (a 429 is handled above, and a spent quota
			// or a bad key does not heal in a second), and an answer whose `Retry-After` is
			// longer than a request may wait.
			failures += 1;
			if (
				error.status < 500 ||
				!another ||
				failures >= policy.attempts ||
				retryAfterExceeds(error.retryAfterMs, policy.maxDelayMs)
			) {
				throw error;
			}
			// A declined request waits out the shared pause in its next turn; any other 5xx backs
			// off on its own.
			if (!declined) {
				await sleep(
					backoffDelay(failures - 1, {
						baseDelayMs: policy.baseDelayMs,
						maxDelayMs: policy.maxDelayMs,
						retryAfterMs: error.retryAfterMs,
					}),
				);
			}
		}
	}

	return { get, quota: () => lastQuota };
}
