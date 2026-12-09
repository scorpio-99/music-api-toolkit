import { redactUrl } from './redact';

export interface MusicApiErrorOptions {
	/** The module's short name ('wikidata', 'apple-music', …). */
	provider?: string;
	cause?: unknown;
}

/** Base of every error the library throws on purpose; `instanceof MusicApiError` separates
 *  them from programming errors. `provider` is the module's short name ('wikidata',
 *  'apple-music', …), absent for errors that belong to no provider. */
export class MusicApiError extends Error {
	readonly provider?: string;

	constructor(message: string, options?: MusicApiErrorOptions) {
		super(message, options?.cause === undefined ? undefined : { cause: options.cause });
		// A consumer toolchain that compiles classes down to ES5 loses the prototype chain of
		// an `Error` subclass; without this `instanceof` fails there.
		Object.setPrototypeOf(this, new.target.prototype);
		this.name = 'MusicApiError';
		this.provider = options?.provider;
		// A runtime whose `Error` ignores the options bag would drop the cause.
		if (options?.cause !== undefined && this.cause === undefined) {
			Object.defineProperty(this, 'cause', {
				value: options.cause,
				configurable: true,
				writable: true,
			});
		}
	}
}

/** Invalid configuration, detected when a factory or helper is called: a missing or
 *  browser-like User-Agent, no `fetch` available, a non-positive concurrency. Never retried. */
export class ConfigError extends MusicApiError {
	constructor(message: string, options?: MusicApiErrorOptions) {
		super(message, options);
		this.name = 'ConfigError';
	}
}

export interface TimeoutErrorOptions extends MusicApiErrorOptions {
	timeoutMs: number;
}

/** No complete answer (headers AND body) within `timeoutMs`. */
export class TimeoutError extends MusicApiError {
	readonly timeoutMs: number;

	constructor(message: string, options: TimeoutErrorOptions) {
		super(message, options);
		this.name = 'TimeoutError';
		this.timeoutMs = options.timeoutMs;
	}
}

/** `fetch` itself rejected (DNS, connection reset, offline). The original is `cause`. */
export class NetworkError extends MusicApiError {
	constructor(message: string, options?: MusicApiErrorOptions) {
		super(message, options);
		this.name = 'NetworkError';
	}
}

export interface HttpErrorOptions extends MusicApiErrorOptions {
	status: number;
	/** Stored redacted, whatever is passed. */
	url: string;
	code?: string;
	retryAfterMs?: number;
}

/** A response with a non-ok status that the calling module does not treat as a definitive
 *  miss. `url` is REDACTED (origin + path, see `redactUrl`): query strings carry API keys.
 *  `code` is the provider's own error code when the body named one. The constructor redacts
 *  `url` only: a subclass that writes its own message keeps keys and tokens out of it. */
export class HttpError extends MusicApiError {
	readonly status: number;
	readonly url: string;
	readonly code?: string;
	/** From `Retry-After`, in ms, when the response carried a usable one. */
	readonly retryAfterMs?: number;

	constructor(message: string, options: HttpErrorOptions) {
		super(message, options);
		this.name = 'HttpError';
		this.status = options.status;
		this.url = redactUrl(options.url);
		this.code = options.code;
		this.retryAfterMs = options.retryAfterMs;
	}
}

/** HTTP 429. A subclass so callers can branch without comparing status numbers; provider
 *  modules subclass it further where they can tell budgets apart (per-second vs. per-day). */
export class RateLimitError extends HttpError {
	constructor(message: string, options: HttpErrorOptions) {
		super(message, options);
		this.name = 'RateLimitError';
	}
}

export interface ParseErrorOptions extends MusicApiErrorOptions {
	/** Stored redacted, whatever is passed. */
	url: string;
}

/** An ok response whose body is not valid JSON. Says nothing about the resource, so it is
 *  an error (never cached), not a miss. */
export class ParseError extends MusicApiError {
	readonly url: string;

	constructor(message: string, options: ParseErrorOptions) {
		super(message, options);
		this.name = 'ParseError';
		this.url = redactUrl(options.url);
	}
}
