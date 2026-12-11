import {
	ConfigError,
	DEFAULT_TIMEOUT_MS,
	RateLimitError,
	TimeoutError,
	assertUserAgent,
	createClock,
	createQueueDeadline,
	createUserAgent,
	elapsedMs,
	isQueueTicket,
	requestJson,
	resolveFetch,
	safeLogger,
	type JsonResponse,
	type QueueDeadline,
	type UserAgentParts,
} from '../core/index';
import {
	WIKIMEDIA_PROVIDER,
	classifyWikimediaResponse,
	isWikimediaHost,
	parseWikimediaUrl,
	type WikimediaTarget,
} from './classify';
import { createWikimediaGate } from './gate';
import type { WikimediaClient, WikimediaClientConfig, WikimediaReadOptions } from './types';

function resolveUserAgent(userAgent: string | UserAgentParts): string {
	if (typeof userAgent === 'object' && userAgent !== null) {
		return createUserAgent(userAgent, WIKIMEDIA_PROVIDER);
	}
	return assertUserAgent(userAgent, WIKIMEDIA_PROVIDER);
}

const PRIORITIES: ReadonlySet<unknown> = new Set(['high', 'normal', 'low']);

/** A per-request value: a call argument, so a wrong one is a `RangeError`. */
function assertRequestTimeout(value: number): void {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
		throw new RangeError(
			`${WIKIMEDIA_PROVIDER}: \`timeoutMs\` must be a positive number, got ${String(value)}.`,
		);
	}
}

/** A queue bound: a positive number, or `false` for none. */
function isQueueBound(value: unknown): value is number | false {
	return value === false || (typeof value === 'number' && value > 0 && !Number.isNaN(value));
}

function configError(message: string): ConfigError {
	return new ConfigError(`${WIKIMEDIA_PROVIDER}: ${message}`, { provider: WIKIMEDIA_PROVIDER });
}

/** An option under a name the client does not read is a mistake the caller cannot see: the
 *  default would apply without a word. */
function assertKnownFields(where: string, value: object, known: readonly string[]): void {
	for (const field of Object.keys(value)) {
		if (!known.includes(field)) {
			throw configError(`unknown option \`${where}${field}\`; the options are ${known.join(', ')}.`);
		}
	}
}

/** `value`, or `fallback` when it is left out. `null` is not "left out": it is refused, so a
 *  value that went missing on its way into the configuration does not pass as the default. */
function orDefault<T>(name: string, value: T | null | undefined, fallback: T): T {
	if (value === null) throw configError(`\`${name}\` must not be null; leave it out for the default.`);
	return value === undefined ? fallback : value;
}

/** `value` when it is an object, `undefined` when it is left out; anything else is refused. */
function optionalObject<T extends object>(
	name: string,
	value: T | undefined,
	known: readonly string[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw configError(`\`${name}\` must be an object, got ${value === null ? 'null' : typeof value}.`);
	}
	assertKnownFields(`${name}.`, value, known);
	return value;
}

const CONFIG_FIELDS = [
	'userAgent',
	'fetch',
	'logger',
	'timeoutMs',
	'limits',
	'retry',
	'maxCooldownWaitMs',
	'maxCooldownMs',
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
const RETRY_FIELDS = ['baseDelayMs', 'maxDelayMs'];
const SLOW_REQUEST_FIELDS = ['thresholdMs', 'pauseMs'];

function queryString(params: Record<string, string>): string {
	return Object.entries(params)
		.map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
		.join('&');
}

/**
 * The one client for every Wikimedia host. Create ONE per process and hand it to every module
 * that reads from Wikimedia: the limits are counted per instance, and a second instance sends
 * a second full share.
 */
export function createWikimediaClient(config: WikimediaClientConfig): WikimediaClient {
	if (typeof config !== 'object' || config === null) {
		throw configError('the configuration must be an object with a `userAgent`.');
	}
	assertKnownFields('', config, CONFIG_FIELDS);
	const userAgent = resolveUserAgent(config.userAgent);
	const fetch = resolveFetch(config.fetch, WIKIMEDIA_PROVIDER);
	const logger = safeLogger(config.logger);
	const defaultTimeoutMs = orDefault('timeoutMs', config.timeoutMs, DEFAULT_TIMEOUT_MS);
	if (typeof defaultTimeoutMs !== 'number' || !Number.isFinite(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
		throw configError(`\`timeoutMs\` must be a positive number, got ${String(defaultTimeoutMs)}.`);
	}

	const defaultMaxQueueMs = orDefault<number | false>('maxQueueMs', config.maxQueueMs, false);
	if (!isQueueBound(defaultMaxQueueMs)) {
		throw configError(
			`\`maxQueueMs\` must be a positive number or false, got ${String(defaultMaxQueueMs)}.`,
		);
	}

	const limits = optionalObject('limits', config.limits, LIMIT_FIELDS);
	const retry = optionalObject('retry', config.retry, RETRY_FIELDS);
	const slowRequest =
		config.slowRequest === false
			? false
			: optionalObject('slowRequest', config.slowRequest, SLOW_REQUEST_FIELDS);

	const slowThresholdMs =
		slowRequest === false
			? undefined
			: orDefault('slowRequest.thresholdMs', slowRequest?.thresholdMs, 1_000);
	const slowPauseMs =
		slowRequest === false ? 0 : orDefault('slowRequest.pauseMs', slowRequest?.pauseMs, 5_000);
	if (
		slowThresholdMs !== undefined &&
		(typeof slowThresholdMs !== 'number' || !Number.isFinite(slowThresholdMs) || slowThresholdMs < 0)
	) {
		throw configError(
			`\`slowRequest.thresholdMs\` must be a non-negative number, got ${String(slowThresholdMs)}.`,
		);
	}
	if (typeof slowPauseMs !== 'number' || !Number.isFinite(slowPauseMs) || slowPauseMs < 0) {
		throw configError(
			`\`slowRequest.pauseMs\` must be a non-negative number, got ${String(slowPauseMs)}.`,
		);
	}

	const gate = createWikimediaGate({
		actionConcurrency: orDefault('limits.actionConcurrency', limits?.actionConcurrency, 1),
		restConcurrency: orDefault('limits.restConcurrency', limits?.restConcurrency, 2),
		metricsConcurrency: orDefault('limits.metricsConcurrency', limits?.metricsConcurrency, 1),
		minIntervalMs: orDefault('limits.minIntervalMs', limits?.minIntervalMs, 250),
		requestsPerSecond: orDefault('limits.requestsPerSecond', limits?.requestsPerSecond, 4),
		requestsPerMinute: orDefault('limits.requestsPerMinute', limits?.requestsPerMinute, 180),
		maxConcurrent: orDefault('limits.maxConcurrent', limits?.maxConcurrent, false),
		retryBaseDelayMs: orDefault('retry.baseDelayMs', retry?.baseDelayMs, 5_000),
		retryMaxDelayMs: orDefault('retry.maxDelayMs', retry?.maxDelayMs, 60_000),
		maxCooldownWaitMs: orDefault('maxCooldownWaitMs', config.maxCooldownWaitMs, 10_000),
		maxCooldownMs: orDefault('maxCooldownMs', config.maxCooldownMs, 300_000),
		stallBreaker: orDefault('stallBreaker', config.stallBreaker, undefined),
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
			if (error instanceof TimeoutError) {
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
		const timeoutMs = options?.timeoutMs === undefined ? defaultTimeoutMs : options.timeoutMs;
		assertRequestTimeout(timeoutMs);
		const priority = options?.priority === undefined ? 'normal' : options.priority;
		if (!PRIORITIES.has(priority)) {
			throw new TypeError(`${WIKIMEDIA_PROVIDER}: \`priority\` must be "high", "normal" or "low".`);
		}
		const ticket = options?.ticket;
		if (ticket !== undefined && !isQueueTicket(ticket)) {
			throw new TypeError(
				`${WIKIMEDIA_PROVIDER}: \`ticket\` must be a ticket from \`createQueueTicket\`.`,
			);
		}
		const maxQueueMs = options?.maxQueueMs === undefined ? defaultMaxQueueMs : options.maxQueueMs;
		if (!isQueueBound(maxQueueMs)) {
			throw new RangeError(
				`${WIKIMEDIA_PROVIDER}: \`maxQueueMs\` must be a positive number or false, got ${String(maxQueueMs)}.`,
			);
		}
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

	async function getJson<T>(url: string, options?: WikimediaReadOptions): Promise<T | null> {
		const target = parseWikimediaUrl(url);
		if (target === null) {
			throw new TypeError(
				`${WIKIMEDIA_PROVIDER}: the client only requests https URLs on wikidata.org, wikipedia.org, wikimedia.org and their subdomains.`,
			);
		}
		return (await request(target, options, false)) as T | null;
	}

	async function action<T>(
		host: string,
		params: Record<string, string>,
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
					`${WIKIMEDIA_PROVIDER}: the parameter \`${name}\` must be a string, got ${value === null ? 'null' : typeof value}.`,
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
