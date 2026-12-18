import {
	HttpError,
	RateLimitError,
	retryAfterMsOf,
	toHttpError,
	type JsonResponse,
	type MusicApiError,
} from '../core/internal';
import { WikimediaApiError } from './errors';

export const WIKIMEDIA_PROVIDER = 'wikimedia';

export type WikimediaLane = 'action' | 'rest' | 'metrics';

export interface WikimediaTarget {
	url: string;
	host: string;
	lane: WikimediaLane;
}

const HOST_PATTERN = /^(?:[a-z0-9-]+\.)*(?:wikidata|wikipedia|wikimedia)\.org$/i;
const ACTION_PATH_PATTERN = /^\/+w\/api\.php(?:\/|$)/;
const URL_PATTERN = /^https:\/\/([a-z0-9.-]+)(\/[^?#]*)?(?:[?#].*)?$/i;

/** Whether `host` is wikidata.org, wikipedia.org, wikimedia.org or a subdomain of one. */
export function isWikimediaHost(host: string): boolean {
	return HOST_PATTERN.test(host);
}

/**
 * Host and lane of `url`, or `null` when it is not an https URL on a Wikimedia host. The host
 * is read by pattern up to the first `/`, `?` or `#`, so a look-alike
 * (`https://wikipedia.org.example/`, `https://wikipedia.org@example.org/`) does not pass.
 */
export function parseWikimediaUrl(url: string): WikimediaTarget | null {
	// Whitespace and control characters never belong in a request URL.
	// eslint-disable-next-line no-control-regex
	if (typeof url !== 'string' || /[\u0000- ]/.test(url)) return null;
	const match = URL_PATTERN.exec(url);
	const host = match?.[1]?.toLowerCase();
	if (host === undefined || !isWikimediaHost(host)) return null;
	const path = match?.[2] ?? '/';
	let lane: WikimediaLane = 'rest';
	// By pattern, not by equality: `//w/api.php` and `/w/api.php/x` reach the same endpoint,
	// and on the REST lane they would run three at once with their error bodies unread.
	if (ACTION_PATH_PATTERN.test(path)) lane = 'action';
	else if (host === 'wikimedia.org' && path.startsWith('/api/rest_v1/metrics/')) lane = 'metrics';
	return { url, host, lane };
}

type WikimediaVerdict =
	| { kind: 'value'; data: unknown }
	/** HTTP 404: a definitive "no such page / no data". `error` is for a caller that cannot
	 *  read it as a miss. */
	| { kind: 'missing'; error: HttpError }
	/** The provider asks the client to slow down; the whole gate pauses. */
	| { kind: 'throttled'; error: HttpError; retryAfterMs: number | undefined }
	| { kind: 'failed'; error: MusicApiError };

/** Throttle codes of the Action API, sent under HTTP 200. */
const THROTTLE_CODES: ReadonlySet<string> = new Set(['ratelimited', 'maxlag']);

/** The code is the server's text and travels into messages and logs. */
const MAX_ERROR_CODE_LENGTH = 200;

function errorCodeOf(data: unknown): string | undefined {
	if (typeof data !== 'object' || data === null || !('error' in data)) return undefined;
	const { error } = data as { error?: unknown };
	if (error === undefined || error === null) return undefined;
	const code = (error as { code?: unknown }).code;
	return typeof code === 'string' && code !== '' ? code.slice(0, MAX_ERROR_CODE_LENGTH) : 'unknown';
}

/**
 * What an answered request means. Only 404 is a miss. Every other non-ok status is a failure,
 * 403 and 4xx included: Wikimedia answers 403 to clients it cannot identify (a missing or
 * generic User-Agent), and a 400 is a malformed request — read as "no data", either would be
 * cached as a miss.
 */
export function classifyWikimediaResponse(target: WikimediaTarget, response: JsonResponse): WikimediaVerdict {
	const request = { provider: WIKIMEDIA_PROVIDER, url: target.url };
	const { status } = response;

	if (!response.ok) {
		const error = toHttpError(request, response);
		if (status === 404) return { kind: 'missing', error };
		if (status === 429 || status === 503) {
			// 503 is Wikimedia's other way of saying "slow down" and pauses the gate like a
			// 429, so it carries the same class: a caller branches on one thing.
			// `toHttpError` already gives a 429 its class.
			const throttle =
				status === 429
					? error
					: new RateLimitError(error.message, {
							provider: WIKIMEDIA_PROVIDER,
							status,
							url: target.url,
							code: error.code,
							retryAfterMs: error.retryAfterMs,
						});
			return { kind: 'throttled', error: throttle, retryAfterMs: error.retryAfterMs };
		}
		if (status === 403) {
			return {
				kind: 'failed',
				error: new HttpError(
					`${error.message}. Wikimedia answers 403 to clients it cannot identify: check the User-Agent`,
					{
						provider: WIKIMEDIA_PROVIDER,
						status,
						url: target.url,
						retryAfterMs: error.retryAfterMs,
					},
				),
			};
		}
		return { kind: 'failed', error };
	}

	if (target.lane === 'action') {
		const code = errorCodeOf(response.data);
		if (code !== undefined) {
			if (THROTTLE_CODES.has(code)) {
				const retryAfterMs = retryAfterMsOf(response.headers);
				return {
					kind: 'throttled',
					// `status` stays the one received (200): the throttle is in the body.
					error: new RateLimitError(`${WIKIMEDIA_PROVIDER}: ${target.host} answered "${code}"`, {
						provider: WIKIMEDIA_PROVIDER,
						status,
						url: target.url,
						code,
						retryAfterMs,
					}),
					retryAfterMs,
				};
			}
			return {
				kind: 'failed',
				error: new WikimediaApiError(
					`${WIKIMEDIA_PROVIDER}: ${target.host} answered the error "${code}"`,
					{
						provider: WIKIMEDIA_PROVIDER,
						code,
						host: target.host,
					},
				),
			};
		}
	}
	return { kind: 'value', data: response.data };
}
