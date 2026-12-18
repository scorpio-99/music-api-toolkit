import {
	ParseError,
	backoffDelay,
	parseRetryAfter,
	redactUrl,
	retryAfterExceeds,
	type JsonResponse,
	type Logger,
} from '../core/internal';
import type { ResolvedRetry } from './defaults';
import {
	APPLE_MUSIC_PROVIDER,
	AppleMusicError,
	AppleMusicRateLimitError,
	isEmptyRelationshipAnswer,
	parseAppleMusicErrorBody,
} from './errors';
import type { SecretScrubber } from './secrets';
import type { Target, TransportRequest } from './transport-types';

// Response handling: what an answer means, what is thrown for it, and when it is repeated.

/** The statuses that say the CLIENT is too fast, not that one request failed: they pause every
 *  request of the client. */
export function isThrottleAnswer(status: number): boolean {
	return status === 429 || status === 503;
}

/** An envelope that lists nothing (an empty relationship page): a remembered "none". */
export function isEmptyList(envelope: unknown): boolean {
	const data = (envelope as { data?: unknown } | null)?.data;
	return Array.isArray(data) && data.length === 0;
}

/** Whether an ok answer has the member its route promises (`TransportRequest.expect`). */
function hasExpectedShape(envelope: unknown, expect: 'data' | 'results'): boolean {
	if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) return false;
	const member = (envelope as Record<string, unknown>)[expect];
	if (expect === 'data') return Array.isArray(member);
	return typeof member === 'object' && member !== null && !Array.isArray(member);
}

/** The answer `miss` names for a non-ok status that is not repeated, or `undefined` when the
 *  status is a failure. Any 404 of a relationship route other than 40403 (an artist id this
 *  storefront does not carry) is "none" as well: thrown, it would never be remembered, and a
 *  sweep over many artists would ask again for each of them every time. */
function missAnswer(
	status: number,
	code: string | undefined,
	miss: TransportRequest['miss'],
): { value: unknown } | undefined {
	if (status === 404 && miss === 'resource') return { value: null };
	if (miss === 'relationship' && isEmptyRelationshipAnswer(status, code)) return { value: { data: [] } };
	if (status === 404 && miss === 'relationship') return { value: null };
	return undefined;
}

/** The back-off before the repeat of attempt number `attempt` (0 first) of a status that is no
 *  throttle answer, or `undefined` when the server asked for a longer pause than a request
 *  waits and the caller did not choose the capped wait (`backoffDelay` cuts the figure to
 *  `maxDelayMs`). */
export function retryDelayFor(
	attempt: number,
	retryAfterMs: number | undefined,
	retry: ResolvedRetry,
): number | undefined {
	if (retry.onLongRetryAfter !== 'clamp' && retryAfterExceeds(retryAfterMs, retry.maxDelayMs)) {
		return undefined;
	}
	return backoffDelay(attempt, {
		baseDelayMs: retry.baseDelayMs,
		maxDelayMs: retry.maxDelayMs,
		jitterMs: retry.jitterMs,
		retryAfterMs,
	});
}

export function retryAfterOf(response: JsonResponse): number | undefined {
	try {
		return parseRetryAfter(response.headers.get('retry-after'));
	} catch {
		// A header bag that throws has no usable figure.
		return undefined;
	}
}

export interface AnswerReader {
	/** An ok answer, checked before `null` can mean anything: a JSON `null` is no 404. */
	okAnswer(target: Target, response: JsonResponse, expect: TransportRequest['expect']): unknown;
	/** A non-ok answer that is not repeated: the answer `miss` names for it, or the failure. */
	finalAnswer(
		target: Target,
		response: JsonResponse,
		miss: TransportRequest['miss'],
		retryAfterMs: number | undefined,
	): unknown;
}

/** `code`, `title` and `detail` are the server's text and travel into error messages, fields and
 *  log lines: each is cut to this length. */
const MAX_ERROR_TEXT_LENGTH = 200;

export function createAnswerReader(logger: Logger, secrets: SecretScrubber): AnswerReader {
	/** Cut AFTER the redaction: a token cut in two is not found. */
	function shown(text: string | undefined): string | undefined {
		return text === undefined ? undefined : secrets.text(text).slice(0, MAX_ERROR_TEXT_LENGTH);
	}

	function failure(target: Target, status: number, body: unknown, retryAfterMs: number | undefined): Error {
		// The body is the server's text: a gateway that echoes the `Authorization` header would
		// otherwise put the token into the message and the fields.
		const parsed = parseAppleMusicErrorBody(body);
		const code = shown(parsed.code);
		const title = shown(parsed.title);
		const detail = shown(parsed.detail);
		const label = `apple-music: HTTP ${status}${code === undefined ? '' : ` (${code})`}`;
		// Built from the path without its query: what a user typed into a search never reaches
		// a message.
		const message = `${label}${title === undefined ? '' : ` ${title}`} on ${redactUrl(target.path)}`;
		const fields = {
			status,
			url: target.url,
			path: target.path,
			storefront: target.storefront,
			code,
			title,
			detail,
			retryAfterMs,
		};
		// Both classes carry the same fields; the 429 one sits under core's `RateLimitError`.
		return status === 429
			? new AppleMusicRateLimitError(message, fields)
			: new AppleMusicError(message, fields);
	}

	/** An ok answer without the member its route promises: thrown, so nothing stores it. */
	function shapeError(target: Target, expect: 'data' | 'results'): ParseError {
		logger.warn('apple-music: an ok answer without its document', {
			path: redactUrl(target.path),
			expected: expect,
		});
		return new ParseError(
			`apple-music: the answer on ${redactUrl(target.path)} has no \`${expect}\` member`,
			{ provider: APPLE_MUSIC_PROVIDER, url: target.url },
		);
	}

	return {
		okAnswer(target, response, expect) {
			if (expect !== undefined && !hasExpectedShape(response.data, expect)) {
				throw shapeError(target, expect);
			}
			return response.data;
		},
		finalAnswer(target, response, miss, retryAfterMs) {
			const { status } = response;
			const { code } = parseAppleMusicErrorBody(response.data);
			const answer = missAnswer(status, code, miss);
			if (answer !== undefined) return answer.value;

			// Without the query: a search term is not for a log line.
			const context = { status, code: shown(code), path: redactUrl(target.path) };
			// 404 + 40403 is an expected answer wherever it appears, not a fault worth a warning.
			if (isEmptyRelationshipAnswer(status, code))
				logger.debug('apple-music: empty relationship', context);
			else logger.warn('apple-music: request failed', context);
			throw failure(target, status, response.data, retryAfterMs);
		},
	};
}
