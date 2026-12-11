import { HttpError, NetworkError, ParseError, RateLimitError } from './errors';
import type { FetchInitLike, FetchLike, FetchResponseLike, ResponseHeadersLike } from './fetch';
import { redactUrl } from './redact';
import { parseRetryAfter } from './retry';
import { DEFAULT_TIMEOUT_MS, withTimeout } from './timeout';

export interface JsonRequest {
	/** Short module name, carried on every error. */
	provider: string;
	url: string;
	/** Sent as they are. Default: none; the call adds no header of its own. */
	headers?: Record<string, string> | undefined;
	/** Default `DEFAULT_TIMEOUT_MS` (15 000). Covers the request and the body read: without a
	 *  budget a stalled connection holds its caller for as long as the platform lets it. */
	timeoutMs?: number | undefined;
	/** Every token or key this request carries outside its URL (an `Authorization` header, a
	 *  key header), as the plain values. Default: none. They are sent nowhere and stored
	 *  nowhere: a `NetworkError` or `ParseError` this call throws has them taken out of its
	 *  message and of every level of its `cause` (see `redactText` for the spellings that are
	 *  recognised and for what is not). The query values of `url` need no entry here. */
	secrets?: readonly string[] | undefined;
}

export interface JsonResponse {
	readonly ok: boolean;
	readonly status: number;
	readonly headers: ResponseHeadersLike;
	/** The parsed body. On a non-ok response: the parsed error body, or `undefined` when it is
	 *  not JSON (the read is best effort there and never throws). */
	readonly data: unknown;
}

/** What a JSON parser's error may say of the body it could not read: its name and its message
 *  with the quoted piece of the body taken out. Parsers quote the first characters of the
 *  text, whole when it is short, and the body of an answer is not the library's to repeat (a
 *  server or proxy may echo the request's key in it). Everything between the first and the
 *  last double quote goes; a single quoted character (`Unexpected token 'T'`) stays. */
function withoutBodyQuote(error: unknown): unknown {
	if (typeof error !== 'object' || error === null) return undefined;
	const { name, message } = error as { name?: unknown; message?: unknown };
	return {
		name: typeof name === 'string' ? name : 'SyntaxError',
		message: typeof message === 'string' ? message.replace(/"[\s\S]*"/, '"…"') : '',
	};
}

/**
 * One GET, one attempt, no limiter: the transport floor every provider client builds on.
 * Never throws for an HTTP status — the caller decides which statuses are definitive misses
 * (cacheable `null`) and which are failures (`toHttpError`). Throws `TimeoutError`,
 * `NetworkError` (the request or the body read failed, or what `fetch` resolved with is not a
 * response) or `ParseError` (ok status, body not JSON); the `cause` of both is a redacted
 * summary of what was thrown, never that object, with the query values of `url` and the
 * request's `secrets` taken out. Sends no header of its own.
 */
export function requestJson(fetch: FetchLike, request: JsonRequest): Promise<JsonResponse> {
	const { provider, url, secrets } = request;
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
					secrets,
					cause,
				});
			}
			// A fetch replacement that resolves with something else would otherwise fail a few
			// lines on with a `TypeError` that names no provider and reads like a bug here.
			if (
				typeof response !== 'object' ||
				response === null ||
				typeof response.status !== 'number' ||
				typeof response.headers?.get !== 'function'
			) {
				throw new NetworkError(`${provider}: \`fetch\` answered ${redactUrl(url)} with no response`, {
					provider,
					url,
					secrets,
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
					secrets,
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
					secrets,
					cause: withoutBodyQuote(cause),
				});
			}
			return { ok, status, headers, data };
		},
		{ provider },
	);
}

/** The `Retry-After` header, or `null` when there is none or the headers object fails to
 *  answer. A foreign `get` that throws must not replace the status error with its own,
 *  unredacted one: the status is the news, the header only refines it. */
function retryAfterHeader(headers: ResponseHeadersLike): string | null {
	try {
		const value: unknown = headers.get('retry-after');
		return typeof value === 'string' ? value : null;
	} catch {
		return null;
	}
}

/** The pause a response's `Retry-After` names, in ms; `undefined` when the header is missing,
 *  unusable or unreadable. */
export function retryAfterMsOf(headers: ResponseHeadersLike): number | undefined {
	return parseRetryAfter(retryAfterHeader(headers));
}

/** The error for a non-ok `response`: `RateLimitError` on 429, else `HttpError`; `retryAfterMs`
 *  read from its `Retry-After` (left out when the header is missing, unusable or unreadable),
 *  `url` redacted. `code` is the provider's error code, if the caller extracted one from
 *  `response.data`. */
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
		retryAfterMs: retryAfterMsOf(response.headers),
	};
	return response.status === 429 ? new RateLimitError(message, options) : new HttpError(message, options);
}
