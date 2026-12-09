import { HttpError, RateLimitError } from '../core/index';

export const APPLE_MUSIC_PROVIDER = 'apple-music';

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
 *  with the same fields. Never carries the token: not in the message, not in a field. */
export class AppleMusicError extends HttpError {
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
 * one is NOT `instanceof AppleMusicError`; branch on `RateLimitError` or on `status` first.
 */
export class AppleMusicRateLimitError extends RateLimitError {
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

export interface AppleMusicErrorBody {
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

/** Whether `error` is Apple's spelling of an empty relationship: 404 with code 40403
 *  ("No related resources"). The client's relationship and view methods already turn it into
 *  an empty page; this is for callers of `request()`. */
export function isEmptyRelationship(error: unknown): boolean {
	return error instanceof AppleMusicError && isEmptyRelationshipAnswer(error.status, error.code);
}
