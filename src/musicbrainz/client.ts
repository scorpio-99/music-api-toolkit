import {
	ConfigError,
	RateLimitError,
	assertUserAgent,
	createRateLimiter,
	createSemaphore,
	createUserAgent,
	requestJson,
	resolveFetch,
	silentLogger,
	toHttpError,
	type JsonResponse,
	type UserAgentParts,
} from '../core/index';
import { isMbid, parseArtistUrlRelations, parseUrlLookup } from './parse';
import type { MusicBrainzArtistUrlRelation, MusicBrainzClient, MusicBrainzClientConfig } from './types';

const PROVIDER = 'musicbrainz';
const API_ROOT = 'https://musicbrainz.org/ws/2';
/** The service's rule is one request a second; the margin covers timer drift. */
const DEFAULT_MIN_INTERVAL_MS = 1_100;
const MIN_INTERVAL_FLOOR_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 6_000;
const DEFAULT_MAX_COOLDOWN_WAIT_MS = 10_000;
/** The longest pause one declined request can start, whatever its `Retry-After` says: a
 *  mistaken or hostile header must not close the client for the life of the process. */
const MAX_COOLDOWN_MS = 300_000;
/** Assumed from MusicBrainz documentation of batched lookups, not verified against the
 *  service: the most `resource` parameters one URL lookup takes. */
const MAX_URLS_PER_LOOKUP = 100;

function resolveUserAgent(userAgent: string | UserAgentParts): string {
	if (typeof userAgent === 'object' && userAgent !== null) return createUserAgent(userAgent);
	return assertUserAgent(userAgent);
}

/**
 * The lookups an identity bridge needs, and nothing else: there is no generic request, no
 * search, and no way to ask for tags, ratings, annotations or genres — those sub-resources
 * are not public-domain data.
 */
export function createMusicBrainzClient(config: MusicBrainzClientConfig): MusicBrainzClient {
	const userAgent = resolveUserAgent(config?.userAgent);
	const fetch = resolveFetch(config.fetch);
	const logger = config.logger ?? silentLogger;
	const minIntervalMs = config.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
	if (!Number.isFinite(minIntervalMs) || minIntervalMs < MIN_INTERVAL_FLOOR_MS) {
		throw new ConfigError(
			`\`minIntervalMs\` must be at least ${MIN_INTERVAL_FLOOR_MS}, got ${String(minIntervalMs)}: MusicBrainz allows one request a second.`,
			{ provider: PROVIDER },
		);
	}
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new ConfigError(`\`timeoutMs\` must be a positive number, got ${String(timeoutMs)}.`, {
			provider: PROVIDER,
		});
	}
	const maxCooldownWaitMs = config.maxCooldownWaitMs ?? DEFAULT_MAX_COOLDOWN_WAIT_MS;
	if (!Number.isFinite(maxCooldownWaitMs) || maxCooldownWaitMs < 0) {
		throw new ConfigError(
			`\`maxCooldownWaitMs\` must be a non-negative number, got ${String(maxCooldownWaitMs)}.`,
			{ provider: PROVIDER },
		);
	}

	// ONE queue hands out the turns. Callers that each read the time of the last call and
	// sleep on their own all compute the same wait and fire together, and the service then
	// declines the whole burst. Serial on top of the spacing: a stalled request is not
	// joined by a second connection to the same stalled host.
	const serial = createSemaphore(1);
	const pacer = createRateLimiter({ minSpacingMs: minIntervalMs });
	const headers: Record<string, string> = { 'User-Agent': userAgent, Accept: 'application/json' };

	let cooldownUntil = 0;
	let cooldownStatus = 503;

	/** What is left of the pause a `Retry-After` started, 0 for none. */
	function cooldownLeft(): number {
		const now = Date.now();
		// No pause starts longer than `MAX_COOLDOWN_MS`. More than that left means the system
		// clock was set back; the mark is moved, or the pause would grow by the size of the jump.
		if (cooldownUntil - now > MAX_COOLDOWN_MS) cooldownUntil = now + MAX_COOLDOWN_MS;
		return Math.max(0, cooldownUntil - now);
	}

	function refuse(url: string, remainingMs: number): RateLimitError {
		return new RateLimitError(`${PROVIDER}: paused after a declined request, request not sent`, {
			provider: PROVIDER,
			// No response exists; the status is the one that started the pause.
			status: cooldownStatus,
			url,
			retryAfterMs: Math.ceil(remainingMs),
		});
	}

	/** The caller's turn. A pause longer than the tolerated wait rejects instead: the callers
	 *  behind would otherwise sit in the queue for minutes, one after the other. A shorter one
	 *  is waited out in the pacer, which was paused for as long. */
	async function turn(url: string): Promise<void> {
		const left = cooldownLeft();
		if (left > maxCooldownWaitMs) throw refuse(url, left);
		await pacer.acquire();
	}

	/** One paced attempt. A retry here would make every turn behind it wait on a host that
	 *  just failed to answer. A failed turn leaves the queue intact. */
	function request(url: string): Promise<JsonResponse> {
		// Checked before queueing as well: a caller must not wait for the request in flight
		// only to be refused when its turn comes.
		const ahead = cooldownLeft();
		if (ahead > maxCooldownWaitMs) return Promise.reject(refuse(url, ahead));

		return serial.run(async () => {
			await turn(url);
			const response = await requestJson(fetch, { provider: PROVIDER, url, headers, timeoutMs });
			if (response.ok || response.status === 404) return response;

			const error = toHttpError({ provider: PROVIDER, url }, response);
			// 503 is how the service declines a client that is too fast; 429 says the same.
			if (response.status !== 503 && response.status !== 429) throw error;
			if (error.retryAfterMs !== undefined) {
				// Never sent earlier than the service asked: a longer figure than a caller should
				// wait for closes the client for that time (up to the bound) instead of being cut
				// to a wait after which the next request would be declined again.
				const pauseMs = Math.min(error.retryAfterMs, MAX_COOLDOWN_MS);
				const remaining = Math.max(cooldownLeft(), pauseMs);
				cooldownUntil = Date.now() + remaining;
				cooldownStatus = response.status;
				pacer.pause(remaining);
				logger.warn('musicbrainz: declined by musicbrainz.org, turns paused', {
					host: 'musicbrainz.org',
					status: response.status,
					pauseMs,
				});
			}
			throw new RateLimitError(`${PROVIDER}: HTTP ${response.status} from ${error.url}`, {
				provider: PROVIDER,
				status: response.status,
				url,
				retryAfterMs: error.retryAfterMs,
			});
		});
	}

	async function findArtistIdsByUrls(urls: readonly string[]): Promise<string[]> {
		if (!Array.isArray(urls) || urls.some((url) => typeof url !== 'string' || url === '')) {
			throw new TypeError('`urls` must be an array of non-empty strings.');
		}
		if (urls.length > MAX_URLS_PER_LOOKUP) {
			throw new RangeError(`At most ${MAX_URLS_PER_LOOKUP} URLs per lookup, got ${urls.length}.`);
		}
		const asked = [...new Set(urls as readonly string[])];
		if (asked.length === 0) return [];
		const resources = asked.map((url) => `resource=${encodeURIComponent(url)}`).join('&');
		const response = await request(`${API_ROOT}/url?${resources}&inc=artist-rels&fmt=json`);
		// 404: none of the URLs is stored.
		if (!response.ok) return [];
		return parseUrlLookup(response.data, asked);
	}

	async function getArtistUrlRelations(mbid: string): Promise<MusicBrainzArtistUrlRelation[] | null> {
		if (!isMbid(mbid)) throw new TypeError('`mbid` must be a MusicBrainz id (a UUID).');
		const response = await request(`${API_ROOT}/artist/${mbid.toLowerCase()}?inc=url-rels&fmt=json`);
		if (!response.ok) return null;
		return parseArtistUrlRelations(response.data);
	}

	return { findArtistIdsByUrls, getArtistUrlRelations };
}
