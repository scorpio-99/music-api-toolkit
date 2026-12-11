import {
	DEFAULT_TIMEOUT_MS,
	RateLimitError,
	TimeoutError,
	assertKnownFields,
	configFailure,
	loggerOption,
	orDefault,
	type Fail,
	createClock,
	createQueueDeadline,
	elapsedMs,
	isQueueTicket,
	isTimeoutError,
	nonNegativeNumber,
	optionalObject,
	positiveNumber,
	priorityRank,
	queryString,
	queueBound,
	requestJson,
	resolveFetch,
	resolveUserAgent,
	safeLogger,
	shownValue,
	type JsonResponse,
	type QueueDeadline,
} from '../core/internal';
import {
	WIKIMEDIA_PROVIDER,
	classifyWikimediaResponse,
	isWikimediaHost,
	parseWikimediaUrl,
	type WikimediaTarget,
} from './classify';
import { createWikimediaGate } from './gate';
import type { WikimediaClient, WikimediaClientConfig, WikimediaReadOptions } from './types';

const fail: Fail = configFailure(WIKIMEDIA_PROVIDER);

/** A call argument: a wrong one is a `RangeError`. */
function rangeFailure(message: string): never {
	throw new RangeError(`${WIKIMEDIA_PROVIDER}: ${message}`);
}

const CONFIG_FIELDS = [
	'userAgent',
	'fetch',
	'logger',
	'timeoutMs',
	'limits',
	'throttle',
	'slowRequest',
	'maxQueueMs',
	'stallBreaker',
];
const LIMIT_FIELDS = [
	'actionConcurrency',
	'restConcurrency',
	'metricsConcurrency',
	'minIntervalMs',
	'requestsPerSecond',
	'requestsPerMinute',
	'maxConcurrent',
];
const SLOW_REQUEST_FIELDS = ['thresholdMs', 'pauseMs'];

/**
 * The one client for every Wikimedia host. Create ONE per process and hand it to every module
 * that reads from Wikimedia: the limits are counted per instance, and a second instance sends
 * a second full share.
 */
export function createWikimediaClient(config: WikimediaClientConfig): WikimediaClient {
	if (typeof config !== 'object' || config === null) {
		fail('the configuration must be an object with a `userAgent`.');
	}
	assertKnownFields(fail, '', config, CONFIG_FIELDS);
	const userAgent = resolveUserAgent(config.userAgent, WIKIMEDIA_PROVIDER);
	const fetch = resolveFetch(config.fetch, WIKIMEDIA_PROVIDER);
	const logger = safeLogger(loggerOption(fail, config.logger));
	const defaultTimeoutMs = positiveNumber(
		fail,
		'timeoutMs',
		orDefault(fail, 'timeoutMs', config.timeoutMs, DEFAULT_TIMEOUT_MS),
	);
	const defaultMaxQueueMs = queueBound(
		fail,
		'maxQueueMs',
		orDefault(fail, 'maxQueueMs', config.maxQueueMs, false),
	);

	const limits = optionalObject(fail, 'limits', config.limits, LIMIT_FIELDS);
	const slowRequest =
		config.slowRequest === false
			? false
			: optionalObject(fail, 'slowRequest', config.slowRequest, SLOW_REQUEST_FIELDS);

	const slowThresholdMs =
		slowRequest === false
			? undefined
			: nonNegativeNumber(
					fail,
					'slowRequest.thresholdMs',
					orDefault(fail, 'slowRequest.thresholdMs', slowRequest?.thresholdMs, 1_000),
				);
	const slowPauseMs =
		slowRequest === false
			? 0
			: nonNegativeNumber(
					fail,
					'slowRequest.pauseMs',
					orDefault(fail, 'slowRequest.pauseMs', slowRequest?.pauseMs, 5_000),
				);

	const gate = createWikimediaGate({
		actionConcurrency: orDefault(fail, 'limits.actionConcurrency', limits?.actionConcurrency, 1),
		restConcurrency: orDefault(fail, 'limits.restConcurrency', limits?.restConcurrency, 2),
		metricsConcurrency: orDefault(fail, 'limits.metricsConcurrency', limits?.metricsConcurrency, 1),
		minIntervalMs: orDefault(fail, 'limits.minIntervalMs', limits?.minIntervalMs, 250),
		requestsPerSecond: orDefault(fail, 'limits.requestsPerSecond', limits?.requestsPerSecond, 4),
		requestsPerMinute: orDefault(fail, 'limits.requestsPerMinute', limits?.requestsPerMinute, 180),
		maxConcurrent: orDefault(fail, 'limits.maxConcurrent', limits?.maxConcurrent, false),
		throttle: orDefault(fail, 'throttle', config.throttle, undefined),
		stallBreaker: orDefault(fail, 'stallBreaker', config.stallBreaker, undefined),
	});
	const clock = createClock();

	// Both names carry it: a browser drops `User-Agent` from a request without a word, and
	// `Api-User-Agent` is the name Wikimedia reads in its place. Nothing conditional
	// (`If-None-Match`) is ever sent: the pageviews service has answered 304 for the ETag of
	// an unrelated URL.
	const headers: Record<string, string> = {
		'User-Agent': userAgent,
		'Api-User-Agent': userAgent,
		Accept: 'application/json',
	};

	async function send(target: WikimediaTarget, timeoutMs: number): Promise<JsonResponse> {
		const startedAt = clock.now();
		try {
			return await requestJson(fetch, {
				provider: WIKIMEDIA_PROVIDER,
				url: target.url,
				headers,
				timeoutMs,
			});
		} catch (error) {
			// The transport's timeout message names no host, and the host is what tells a
			// throttled Wikidata from a hanging REST endpoint in a log.
			if (isTimeoutError(error)) {
				throw new TimeoutError(
					`${WIKIMEDIA_PROVIDER}: no complete answer from ${target.host} within ${timeoutMs} ms`,
					{ provider: WIKIMEDIA_PROVIDER, timeoutMs, cause: error },
				);
			}
			throw error;
		} finally {
			// Measured however the request ended: one that timed out or lost its connection
			// after the threshold is the slowest kind, and the rule is about what the request
			// cost the server, not about whether an answer arrived.
			if (target.lane === 'action' && slowThresholdMs !== undefined && slowPauseMs > 0) {
				const tookMs = elapsedMs(startedAt, clock.now());
				if (tookMs > slowThresholdMs) {
					gate.pauseLane('action', slowPauseMs);
					logger.debug(
						`${WIKIMEDIA_PROVIDER}: slow request to ${target.host}, Action lane paused`,
						{
							host: target.host,
							tookMs,
							pauseMs: slowPauseMs,
						},
					);
				}
			}
		}
	}

	/** One attempt. Resolves `null` for a 404 unless `missingIsError`. */
	function request(
		target: WikimediaTarget,
		options: WikimediaReadOptions | undefined,
		missingIsError: boolean,
	): Promise<unknown> {
		if (options !== undefined && (typeof options !== 'object' || options === null)) {
			throw new TypeError(`${WIKIMEDIA_PROVIDER}: the options of a request must be an object.`);
		}
		// `null` is not "left out": only a missing value takes the default.
		const timeoutMs = positiveNumber(
			rangeFailure,
			'timeoutMs',
			options?.timeoutMs === undefined ? defaultTimeoutMs : options.timeoutMs,
		);
		const priority = priorityRank(options?.priority, WIKIMEDIA_PROVIDER);
		const ticket = options?.ticket;
		if (ticket !== undefined && !isQueueTicket(ticket)) {
			throw new TypeError(
				`${WIKIMEDIA_PROVIDER}: \`ticket\` must be a ticket from \`createQueueTicket\`.`,
			);
		}
		const maxQueueMs = queueBound(
			rangeFailure,
			'maxQueueMs',
			options?.maxQueueMs === undefined ? defaultMaxQueueMs : options.maxQueueMs,
		);
		// Started when the request is asked for: every wait on the way to the wire counts.
		const deadline: QueueDeadline | undefined =
			maxQueueMs === false
				? undefined
				: createQueueDeadline(maxQueueMs, {
						provider: WIKIMEDIA_PROVIDER,
						subject: `request to ${target.host}`,
					});

		function refuse(remainingMs: number): Error {
			return new RateLimitError(
				`${WIKIMEDIA_PROVIDER}: paused after a throttle answer, request to ${target.host} not sent`,
				// No response exists; 429 is the status the pause stands for.
				{
					provider: WIKIMEDIA_PROVIDER,
					status: 429,
					url: target.url,
					retryAfterMs: Math.ceil(remainingMs),
				},
			);
		}

		// The slot covers the request AND the body read (`requestJson` reads the body inside
		// its deadline): a response whose body is still arriving is still a connection.
		return gate.run(
			target.lane,
			{ priority, ticket, deadline },
			async () => {
				const response = await send(target, timeoutMs);
				const verdict = classifyWikimediaResponse(target, response);
				if (verdict.kind === 'throttled') {
					const pauseMs = gate.throttled(verdict.retryAfterMs);
					logger.warn(`${WIKIMEDIA_PROVIDER}: throttled by ${target.host}, every lane paused`, {
						host: target.host,
						status: response.status,
						pauseMs,
					});
					throw verdict.error;
				}
				gate.answered();
				if (verdict.kind === 'value') return verdict.data;
				if (verdict.kind === 'missing' && !missingIsError) return null;
				throw verdict.error;
			},
			refuse,
		);
	}

	async function getJson<T = unknown>(url: string, options?: WikimediaReadOptions): Promise<T | null> {
		const target = parseWikimediaUrl(url);
		if (target === null) {
			throw new TypeError(
				`${WIKIMEDIA_PROVIDER}: the client only requests https URLs on wikidata.org, wikipedia.org, wikimedia.org and their subdomains.`,
			);
		}
		return (await request(target, options, false)) as T | null;
	}

	async function action<T = unknown>(
		host: string,
		params: Readonly<Record<string, string>>,
		options?: WikimediaReadOptions,
	): Promise<T> {
		if (typeof host !== 'string' || !isWikimediaHost(host)) {
			throw new TypeError(
				`${WIKIMEDIA_PROVIDER}: \`host\` must be wikidata.org, wikipedia.org, wikimedia.org or a subdomain of one, without scheme or path.`,
			);
		}
		// The type says strings; a value that is not one would go out as "undefined" or
		// "[object Object]" and be answered as if it had been asked.
		if (typeof params !== 'object' || params === null || Array.isArray(params)) {
			throw new TypeError(`${WIKIMEDIA_PROVIDER}: \`params\` must be an object of strings.`);
		}
		for (const [name, value] of Object.entries(params)) {
			if (typeof value !== 'string') {
				throw new TypeError(
					`${WIKIMEDIA_PROVIDER}: the parameter \`${name}\` must be a string, got ${shownValue(value)}.`,
				);
			}
		}
		// `origin=*` makes the read anonymous for CORS, which a browser needs and nothing else
		// minds. Set last, so a caller cannot ask for another format.
		const query = queryString({ ...params, format: 'json', origin: '*' });
		const normalizedHost = host.toLowerCase();
		const target: WikimediaTarget = {
			url: `https://${normalizedHost}/w/api.php?${query}`,
			host: normalizedHost,
			lane: 'action',
		};
		return (await request(target, options, true)) as T;
	}

	return { getJson, action };
}
