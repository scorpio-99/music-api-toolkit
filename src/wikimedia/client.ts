import {
	ConfigError,
	DEFAULT_TIMEOUT_MS,
	RateLimitError,
	TimeoutError,
	assertUserAgent,
	createUserAgent,
	requestJson,
	resolveFetch,
	silentLogger,
	type JsonResponse,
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
import type { WikimediaClient, WikimediaClientConfig, WikimediaRequestOptions } from './types';

function resolveUserAgent(userAgent: string | UserAgentParts): string {
	if (typeof userAgent === 'object' && userAgent !== null) return createUserAgent(userAgent);
	return assertUserAgent(userAgent);
}

const PRIORITIES: ReadonlySet<unknown> = new Set(['high', 'normal', 'low']);

/** A per-request value: a call argument, so a wrong one is a `RangeError`. */
function assertRequestTimeout(value: number): void {
	if (!Number.isFinite(value) || value <= 0) {
		throw new RangeError(`\`timeoutMs\` must be a positive number, got ${String(value)}.`);
	}
}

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
	const userAgent = resolveUserAgent(config.userAgent);
	const fetch = resolveFetch(config.fetch);
	const logger = config.logger ?? silentLogger;
	const defaultTimeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!Number.isFinite(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
		throw new ConfigError(`\`timeoutMs\` must be a positive number, got ${String(defaultTimeoutMs)}.`, {
			provider: WIKIMEDIA_PROVIDER,
		});
	}

	const slowThresholdMs =
		config.slowRequest === false ? undefined : (config.slowRequest?.thresholdMs ?? 1_000);
	const slowPauseMs = config.slowRequest === false ? 0 : (config.slowRequest?.pauseMs ?? 5_000);
	if (slowThresholdMs !== undefined && (!Number.isFinite(slowThresholdMs) || slowThresholdMs < 0)) {
		throw new ConfigError(`\`slowRequest.thresholdMs\` must be a non-negative number.`, {
			provider: WIKIMEDIA_PROVIDER,
		});
	}
	if (!Number.isFinite(slowPauseMs) || slowPauseMs < 0) {
		throw new ConfigError(`\`slowRequest.pauseMs\` must be a non-negative number.`, {
			provider: WIKIMEDIA_PROVIDER,
		});
	}

	const gate = createWikimediaGate({
		actionConcurrency: config.limits?.actionConcurrency ?? 1,
		restConcurrency: config.limits?.restConcurrency ?? 3,
		metricsConcurrency: config.limits?.metricsConcurrency ?? 1,
		minIntervalMs: config.limits?.minIntervalMs ?? 250,
		requestsPerSecond: config.limits?.requestsPerSecond ?? 4,
		requestsPerMinute: config.limits?.requestsPerMinute ?? 180,
		backoffBaseMs: config.backoff?.baseMs ?? 5_000,
		backoffMaxMs: config.backoff?.maxMs ?? 60_000,
		maxCooldownWaitMs: config.maxCooldownWaitMs ?? 10_000,
		maxCooldownMs: config.maxCooldownMs ?? 300_000,
	});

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
		const startedAt = Date.now();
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
				const tookMs = Date.now() - startedAt;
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
		options: WikimediaRequestOptions | undefined,
		missingIsError: boolean,
	): Promise<unknown> {
		const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
		assertRequestTimeout(timeoutMs);
		const priority = options?.priority ?? 'normal';
		if (!PRIORITIES.has(priority)) {
			throw new TypeError('`priority` must be "high", "normal" or "low".');
		}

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
			priority,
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

	async function getJson<T>(url: string, options?: WikimediaRequestOptions): Promise<T | null> {
		const target = parseWikimediaUrl(url);
		if (target === null) {
			throw new TypeError(
				'The Wikimedia client only requests https URLs on wikidata.org, wikipedia.org, wikimedia.org and their subdomains.',
			);
		}
		return (await request(target, options, false)) as T | null;
	}

	async function action<T>(
		host: string,
		params: Record<string, string>,
		options?: WikimediaRequestOptions,
	): Promise<T> {
		if (typeof host !== 'string' || !isWikimediaHost(host)) {
			throw new TypeError(
				'`host` must be wikidata.org, wikipedia.org, wikimedia.org or a subdomain of one, without scheme or path.',
			);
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
