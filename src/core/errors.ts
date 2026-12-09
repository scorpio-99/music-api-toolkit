import { redactText, redactUrl } from './redact';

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

export interface NetworkErrorOptions extends MusicApiErrorOptions {
	/** The URL of the request that failed, as sent. Never stored: it only tells the constructor
	 *  which query values and credentials to take out of the message and the cause. */
	url?: string;
}

/** How far down a chain of causes the summary goes. */
const CAUSE_DEPTH = 4;

function readField(source: object, field: string): unknown {
	try {
		return (source as Record<string, unknown>)[field];
	} catch {
		return undefined;
	}
}

/** What a `NetworkError` keeps of a foreign error: its `name`, its `message` and a string or
 *  numeric `code`, each through `redactText`, and the same for its own `cause`. A NEW object:
 *  no other field of the original (`input`, `url`, `request`, `stack`) is carried over. */
function summarizeCause(cause: unknown, url: string | undefined, depth: number): unknown {
	if (cause === undefined || cause === null) return undefined;
	if (typeof cause === 'string') return redactText(cause, url);
	if (typeof cause !== 'object') return typeof cause === 'function' ? undefined : cause;
	const name = readField(cause, 'name');
	const message = readField(cause, 'message');
	const code = readField(cause, 'code');
	const summary = new Error(typeof message === 'string' ? redactText(message, url) : '');
	if (typeof name === 'string' && name !== '') summary.name = redactText(name, url);
	if (typeof code === 'string')
		Object.defineProperty(summary, 'code', { value: redactText(code, url), enumerable: true });
	else if (typeof code === 'number')
		Object.defineProperty(summary, 'code', { value: code, enumerable: true });
	const inner = depth < CAUSE_DEPTH ? summarizeCause(readField(cause, 'cause'), url, depth + 1) : undefined;
	if (inner !== undefined) {
		Object.defineProperty(summary, 'cause', { value: inner, configurable: true, writable: true });
	}
	return summary;
}

/**
 * `fetch` itself rejected (DNS, connection reset, offline), or the body read failed.
 *
 * Safe to log and to hand to a crash reporter whatever the fetch implementation threw: some put
 * the full request URL, query string included, into their message or into fields of the error.
 * `cause` is therefore never the original object but a summary of it (an `Error` with the
 * original's `name`, redacted `message`, `code` and summarised `cause` chain), and `message`
 * goes through `redactText` as well. Pass the request's `url` so its query values are
 * recognised outside a URL too. To test what failed, read `cause.name` and `cause.code`;
 * `instanceof` on the cause does not see the original class.
 */
export class NetworkError extends MusicApiError {
	constructor(message: string, options?: NetworkErrorOptions) {
		super(redactText(message, options?.url), {
			provider: options?.provider,
			cause: summarizeCause(options?.cause, options?.url, 0),
		});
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
