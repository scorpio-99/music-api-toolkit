import { HttpError, NetworkError, ParseError, RateLimitError } from './errors';
import type { FetchInitLike, FetchLike, FetchResponseLike, ResponseHeadersLike } from './fetch';
import { redactUrl } from './redact';
import { parseRetryAfter } from './retry';
import { DEFAULT_TIMEOUT_MS, withTimeout } from './timeout';

export { redactText, redactUrl } from './redact';

export interface JsonRequest {
	/** Short module name, carried on every error. */
	provider: string;
	url: string;
	headers?: Record<string, string>;
	/** Default `DEFAULT_TIMEOUT_MS`. Covers the request and the body read. */
	timeoutMs?: number;
}

export interface JsonResponse {
	readonly ok: boolean;
	readonly status: number;
	readonly headers: ResponseHeadersLike;
	/** The parsed body. On a non-ok response: the parsed error body, or `undefined` when it is
	 *  not JSON (the read is best effort there and never throws). */
	readonly data: unknown;
}

/**
 * One GET, one attempt, no limiter: the transport floor every provider client builds on.
 * Never throws for an HTTP status — the caller decides which statuses are definitive misses
 * (cacheable `null`) and which are failures (`toHttpError`). Throws `TimeoutError`,
 * `NetworkError` (the request or the body read failed; its `cause` is a redacted summary of
 * what the fetch implementation threw, never that object), or `ParseError` (ok status, body not
 * JSON). Sends no header of its own.
 */
export function requestJson(fetch: FetchLike, request: JsonRequest): Promise<JsonResponse> {
	const { provider, url } = request;
	const init: FetchInitLike = {};
	if (request.headers !== undefined) init.headers = request.headers;

	// The body is read INSIDE the deadline: a fetch may resolve on the headers and stream the
	// body, and a timer cleared at the headers would leave that read unbounded.
	return withTimeout(
		request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		async (signal) => {
			let response: FetchResponseLike;
			try {
				response = await fetch(url, { ...init, signal });
			} catch (cause) {
				throw new NetworkError(`${provider}: request to ${redactUrl(url)} failed`, {
					provider,
					url,
					cause,
				});
			}
			const { ok, status, headers } = response;

			if (!ok) {
				// The status is the news; whatever the body does must not replace it.
				let data: unknown;
				try {
					data = JSON.parse(await response.text());
				} catch {
					data = undefined;
				}
				return { ok, status, headers, data };
			}

			// Read as text and parsed here, so a connection that drops mid-body (a network
			// failure) is told apart from a complete body that is not JSON.
			let body: string;
			try {
				body = await response.text();
			} catch (cause) {
				throw new NetworkError(`${provider}: reading the answer of ${redactUrl(url)} failed`, {
					provider,
					url,
					cause,
				});
			}
			let data: unknown;
			try {
				data = JSON.parse(body);
			} catch (cause) {
				throw new ParseError(`${provider}: the answer of ${redactUrl(url)} is not valid JSON`, {
					provider,
					url,
					cause,
				});
			}
			return { ok, status, headers, data };
		},
		{ provider },
	);
}

/** The error for a non-ok `response`: `RateLimitError` on 429, else `HttpError`; `retryAfterMs`
 *  read from its `Retry-After`, `url` redacted. `code` is the provider's error code, if the
 *  caller extracted one from `response.data`. */
export function toHttpError(
	request: Pick<JsonRequest, 'provider' | 'url'>,
	response: Pick<JsonResponse, 'status' | 'headers'>,
	code?: string,
): HttpError {
	const { provider } = request;
	const url = redactUrl(request.url);
	const suffix = code === undefined ? '' : ` (${code})`;
	const message = `${provider}: HTTP ${response.status}${suffix} from ${url}`;
	const options = {
		provider,
		status: response.status,
		url,
		code,
		retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
	};
	return response.status === 429 ? new RateLimitError(message, options) : new HttpError(message, options);
}
