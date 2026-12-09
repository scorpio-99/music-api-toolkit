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
/** The longest `Retry-After` the turns are held for; a larger figure is cut to this. */
const MAX_PAUSE_MS = 60_000;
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
		);
	}
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new ConfigError(`\`timeoutMs\` must be a positive number, got ${String(timeoutMs)}.`);
	}

	// ONE queue hands out the turns. Callers that each read the time of the last call and
	// sleep on their own all compute the same wait and fire together, and the service then
	// declines the whole burst. Serial on top of the spacing: a stalled request is not
	// joined by a second connection to the same stalled host.
	const serial = createSemaphore(1);
	const pacer = createRateLimiter({ minSpacingMs: minIntervalMs });
	const headers: Record<string, string> = { 'User-Agent': userAgent, Accept: 'application/json' };

	/** One paced attempt. A retry here would make every turn behind it wait on a host that
	 *  just failed to answer. A failed turn leaves the queue intact. */
	function request(url: string): Promise<JsonResponse> {
		return serial.run(async () => {
			await pacer.acquire();
			const response = await requestJson(fetch, { provider: PROVIDER, url, headers, timeoutMs });
			if (response.ok || response.status === 404) return response;

			const error = toHttpError({ provider: PROVIDER, url }, response);
			// 503 is how the service declines a client that is too fast; 429 says the same.
			if (response.status !== 503 && response.status !== 429) throw error;
			if (error.retryAfterMs !== undefined) {
				const pauseMs = Math.min(error.retryAfterMs, MAX_PAUSE_MS);
				pacer.pause(pauseMs);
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
