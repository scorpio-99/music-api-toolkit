import {
	HttpError,
	RateLimitError,
	brandError,
	hasErrorBrand,
	type MusicApiErrorOptions,
} from '../core/internal';

export const APPLE_MUSIC_PROVIDER = 'apple-music';

/** Apple's code for "No related resources": how the API spells an empty relationship. */
const EMPTY_RELATIONSHIP_CODE = '40403';

/** What the two error classes of the module are built from. */
export interface AppleMusicErrorOptions extends MusicApiErrorOptions {
	/** Always `'apple-music'`, whatever is passed. */
	provider?: 'apple-music' | undefined;
	/** The HTTP status received; for a request refused unsent during a pause, the status of
	 *  the answer that started the pause. */
	status: number;
	/** The request's URL; stored redacted (origin and path, no query). */
	url: string;
	/** What follows the storefront in the URL, without the query (see `AppleMusicError.path`). */
	path: string;
	/** The request's storefront; empty for the routes outside a storefront. */
	storefront: string;
	/** Apple's error code from the first entry of the body's `errors[]` (`'40403'`), when the
	 *  body named one. */
	code?: string | undefined;
	/** `title` of that entry. */
	title?: string | undefined;
	/** `detail` of that entry. */
	detail?: string | undefined;
	/** How long Apple asked the client to stay away, in ms: from `Retry-After`, or what is
	 *  left of the pause in force for a request refused unsent. */
	retryAfterMs?: number | undefined;
}

/** A non-ok catalog response left after the retries; a final 429 is `AppleMusicRateLimitError`
 *  with the same fields (`isAppleMusicError` accepts both). The token is not put into the
 *  message or a field, and what the body quotes of it is replaced in the spellings core's
 *  `redactText` finds (as sent, percent-encoded, base64); another letter case or a cut-off
 *  piece of it is not recognised. Test for it with `isAppleMusicError`. */
export class AppleMusicError extends HttpError {
	/** The marker both error classes of this module carry. */
	declare readonly provider: 'apple-music';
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
		brandError(this, 'AppleMusicError');
		this.path = options.path;
		this.storefront = options.storefront;
		this.title = options.title;
		this.detail = options.detail;
	}
}

/**
 * A 429 left after the retries, one whose `Retry-After` is above `retry.maxDelayMs`, or a
 * request refused unsent while such a pause is in force. It extends core's `RateLimitError`
 * (`isRateLimitError` and `retryAfterMs` work as in every module) and carries the fields of
 * `AppleMusicError`. A class has one parent: this one is NOT an `AppleMusicError`;
 * `isAppleMusicError` recognises both, `isAppleMusicRateLimitError` this one.
 */
export class AppleMusicRateLimitError extends RateLimitError {
	/** The marker both error classes of this module carry. */
	declare readonly provider: 'apple-music';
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
		brandError(this, 'AppleMusicRateLimitError');
		this.path = options.path;
		this.storefront = options.storefront;
		this.title = options.title;
		this.detail = options.detail;
	}
}

interface AppleMusicErrorBody {
	code?: string | undefined;
	title?: string | undefined;
	detail?: string | undefined;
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

/** Whether `value` is a non-ok answer of the Apple Music API as this module throws it:
 *  `AppleMusicError` or `AppleMusicRateLimitError`, which share `path`, `storefront`, `title`,
 *  `detail` and `provider: 'apple-music'` but not a parent class of their own. Not true for the
 *  core errors a request can end in (`NetworkError`, `TimeoutError`, `ParseError`). Holds for
 *  an error from either copy of the package (ESM or CommonJS), where `instanceof` does not. */
export function isAppleMusicError(value: unknown): value is AppleMusicError | AppleMusicRateLimitError {
	return hasErrorBrand(value, 'AppleMusicError') || hasErrorBrand(value, 'AppleMusicRateLimitError');
}

/** Whether `value` is an `AppleMusicRateLimitError`, from either copy of the package. */
export function isAppleMusicRateLimitError(value: unknown): value is AppleMusicRateLimitError {
	return hasErrorBrand(value, 'AppleMusicRateLimitError');
}

/** Whether `error` is Apple's spelling of an empty relationship: an `AppleMusicError` with
 *  status 404 and code 40403 ("No related resources"), from either copy of the package. The
 *  client's relationship and view methods already turn it into an empty page; this is for
 *  callers of `request()`. */
export function isAppleMusicEmptyRelationship(error: unknown): error is AppleMusicError {
	if (!hasErrorBrand(error, 'AppleMusicError')) return false;
	const { status, code } = error as AppleMusicError;
	return isEmptyRelationshipAnswer(status, code);
}
