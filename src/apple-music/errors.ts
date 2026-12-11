import { HttpError, RateLimitError } from '../core/internal';

export const APPLE_MUSIC_PROVIDER = 'apple-music' as const;

/** Apple's code for "No related resources": how the API spells an empty relationship. */
const EMPTY_RELATIONSHIP_CODE = '40403';

export interface AppleMusicErrorOptions {
	status: number;
	url: string;
	path: string;
	storefront: string;
	code?: string;
	title?: string;
	detail?: string;
	retryAfterMs?: number;
	cause?: unknown;
}

/** A non-ok catalog response left after the retries; a final 429 is `AppleMusicRateLimitError`
 *  with the same fields (`isAppleMusicError` accepts both). The token is not put into the
 *  message or a field, and what the body quotes of it is replaced in the spellings core's
 *  `redactText` finds (as sent, percent-encoded, base64); another letter case or a cut-off
 *  piece of it is not recognised. */
export class AppleMusicError extends HttpError {
	/** The marker both error classes of this module carry. */
	declare readonly provider: typeof APPLE_MUSIC_PROVIDER;
	/** What follows the storefront in the URL, WITHOUT the query: a query carries what a user
	 *  typed into a search, and an error travels to logs and crash reporters. */
	readonly path: string;
	/** Empty for the storefront-less routes (`/v1/storefronts`). */
	readonly storefront: string;
	/** From the first entry of Apple's `errors[]`, when the body parsed. */
	readonly title?: string;
	readonly detail?: string;

	constructor(message: string, options: AppleMusicErrorOptions) {
		super(message, {
			provider: APPLE_MUSIC_PROVIDER,
			status: options.status,
			url: options.url,
			code: options.code,
			retryAfterMs: options.retryAfterMs,
			cause: options.cause,
		});
		this.name = 'AppleMusicError';
		this.path = options.path;
		this.storefront = options.storefront;
		this.title = options.title;
		this.detail = options.detail;
	}
}

/**
 * A 429 left after the retries, or one whose `Retry-After` is above `retry.maxDelayMs`. It
 * extends core's `RateLimitError` (so `instanceof RateLimitError` and `retryAfterMs` work as
 * in every module) and carries the fields of `AppleMusicError`. A class has one parent: this
 * one is NOT `instanceof AppleMusicError`. `isAppleMusicError` recognises both.
 */
export class AppleMusicRateLimitError extends RateLimitError {
	/** The marker both error classes of this module carry. */
	declare readonly provider: typeof APPLE_MUSIC_PROVIDER;
	/** See `AppleMusicError.path`. */
	readonly path: string;
	readonly storefront: string;
	readonly title?: string;
	readonly detail?: string;

	constructor(message: string, options: AppleMusicErrorOptions) {
		super(message, {
			provider: APPLE_MUSIC_PROVIDER,
			status: options.status,
			url: options.url,
			code: options.code,
			retryAfterMs: options.retryAfterMs,
			cause: options.cause,
		});
		this.name = 'AppleMusicRateLimitError';
		this.path = options.path;
		this.storefront = options.storefront;
		this.title = options.title;
		this.detail = options.detail;
	}
}

interface AppleMusicErrorBody {
	code?: string;
	title?: string;
	detail?: string;
}

function textOf(value: unknown): string | undefined {
	if (typeof value === 'string' && value !== '') return value;
	if (typeof value === 'number') return String(value);
	return undefined;
}

/** The first entry of the `errors[]` array of an Apple error body; `{}` for anything else. */
export function parseAppleMusicErrorBody(body: unknown): AppleMusicErrorBody {
	if (typeof body !== 'object' || body === null) return {};
	const errors = (body as { errors?: unknown }).errors;
	if (!Array.isArray(errors)) return {};
	const first: unknown = errors[0];
	if (typeof first !== 'object' || first === null) return {};
	const entry = first as { code?: unknown; title?: unknown; detail?: unknown };
	return { code: textOf(entry.code), title: textOf(entry.title), detail: textOf(entry.detail) };
}

export function isEmptyRelationshipAnswer(status: number, code: string | undefined): boolean {
	return status === 404 && code === EMPTY_RELATIONSHIP_CODE;
}

/** Whether `error` is a non-ok answer of the Apple Music API as this module throws it:
 *  `AppleMusicError` or `AppleMusicRateLimitError`, which share `path`, `storefront`, `title`,
 *  `detail` and `provider: 'apple-music'` but not a parent class of their own. Not true for the
 *  core errors a request can end in (`NetworkError`, `TimeoutError`, `ParseError`). */
export function isAppleMusicError(error: unknown): error is AppleMusicError | AppleMusicRateLimitError {
	return error instanceof AppleMusicError || error instanceof AppleMusicRateLimitError;
}

/** Whether `error` is Apple's spelling of an empty relationship: 404 with code 40403
 *  ("No related resources"). The client's relationship and view methods already turn it into
 *  an empty page; this is for callers of `request()`. */
export function isAppleMusicEmptyRelationship(error: unknown): boolean {
	return error instanceof AppleMusicError && isEmptyRelationshipAnswer(error.status, error.code);
}
